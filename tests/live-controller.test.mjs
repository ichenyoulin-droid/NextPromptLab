import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createContext, runInContext} from 'node:vm';
import predictionContracts from '../runtime/cockpit/prediction-contracts.json' with {type: 'json'};
import {
  attachLiveController, attachLiveControllerWhenReady, LiveControllerError,
  selectTarget, validatePort, formatControllerError, validatePredictionContracts,
} from '../live-controller.mjs';

const port = 9222;
const compatibility = {state: 'verified', contract: 'codex-live-v4', profile: 'codex-26.1215'};
const target = {
  id: 'main', type: 'page', url: 'app://-/index.html',
  webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/main-id`,
};

class FakeWebSocket {
  static instances = [];
  static onSend = null;

  constructor(url) {
    this.url = url;
    this.listeners = new Map();
    this.sent = [];
    this.closed = false;
    FakeWebSocket.instances.push(this);
    queueMicrotask(() => this.emit('open', {}));
  }

  addEventListener(name, listener) {
    if (!this.listeners.has(name)) this.listeners.set(name, new Set());
    this.listeners.get(name).add(listener);
  }

  removeEventListener(name, listener) { this.listeners.get(name)?.delete(listener); }

  emit(name, event) {
    for (const listener of this.listeners.get(name) ?? []) listener(event);
  }

  reply(message) { this.emit('message', {data: JSON.stringify(message)}); }

  send(text) {
    const message = JSON.parse(text);
    this.sent.push(message);
    FakeWebSocket.onSend?.(this, message);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.emit('close', {});
  }
}

function response(payload = [target]) {
  return {
    ok: true,
    async text() { return JSON.stringify(payload); },
  };
}

function resetSocket(handler) {
  FakeWebSocket.instances.length = 0;
  FakeWebSocket.onSend = handler;
}

test('port validation is explicit and bounded', () => {
  assert.equal(validatePort('1'), 1);
  assert.equal(validatePort(65535), 65535);
  for (const value of [undefined, '', '1.5', '1e3', '-1', 0, 65536, '65536'])
    assert.throws(() => validatePort(value), error => error.code === 'invalid-port');
});

test('target selection rejects every non-loopback or non-app variant', () => {
  const unsafe = [
    {...target, url: 'app://-/other.html'},
    {...target, type: 'worker'},
    {...target, webSocketDebuggerUrl: `ws://localhost:${port}/devtools/page/a`},
    {...target, webSocketDebuggerUrl: `ws://127.0.0.1:${port + 1}/devtools/page/a`},
    {...target, webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/`},
    {...target, webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/a?x=1`},
    {...target, webSocketDebuggerUrl: `wss://127.0.0.1:${port}/devtools/page/a`},
  ];
  assert.deepEqual(selectTarget([...unsafe, target], port), target);
  assert.throws(() => selectTarget(unsafe, port), error => error.code === 'target-not-found');
  assert.throws(() => selectTarget([target, {...target, id: 'two'}], port),
    error => error.code === 'ambiguous-target');
});

test('attaches in the main context, retries editor readiness, and disposes without reload', async () => {
  let installs = 0;
  resetSocket((socket, message) => queueMicrotask(() => {
    if (message.method === 'Page.enable') return socket.reply({id: message.id, result: {}});
    if (message.method === 'Page.getFrameTree')
      return socket.reply({id: message.id, result: {frameTree: {frame: {id: 'frame-main'}}}});
    if (message.method === 'Runtime.enable') {
      socket.reply({method: 'Runtime.executionContextCreated', params: {context: {
        id: 7, auxData: {isDefault: true, frameId: 'frame-main'},
      }}});
      return socket.reply({id: message.id, result: {}});
    }
    if (message.method === 'Runtime.evaluate') {
      assert.equal(message.params.contextId, 7);
      if (message.params.expression.includes('runtime-bootstrapped')) {
        assert.match(message.params.expression, /cockpit-native-predictions-v4/);
        assert.match(message.params.expression, /__cockpitPredictionRspack/);
        assert.match(message.params.expression, /__cockpitLivePredictions/);
        assert.match(message.params.expression, /__cockpitServiceRspack/);
        return socket.reply({id: message.id, result: {result: {
          type: 'object', value: {ok: true, reason: 'runtime-bootstrapped'},
        }}});
      }
      if (message.params.expression.includes('verifyRequestedDocument')) {
        installs++;
        const value = installs === 1
          ? {ok: false, reason: 'prediction-editor-pending'}
          : {ok: true, live: true, reason: 'native-predictions-live', compatibility};
        return socket.reply({id: message.id, result: {result: {type: 'object', value}}});
      }
      assert.match(message.params.expression, /runtime\?\.dispose/);
      return socket.reply({id: message.id, result: {result: {
        type: 'object', value: {ok: true, reason: 'disposed'},
      }}});
    }
    throw new Error(`Unexpected CDP method ${message.method}`);
  }));
  const calls = [];
  const controller = await attachLiveController({
    port,
    fetchImpl: async (url, options) => {
      calls.push({url, options});
      return response();
    },
    WebSocketImpl: FakeWebSocket,
    requestTimeoutMs: 200,
    discoveryTimeoutMs: 200,
    installAttempts: 3,
    retryDelayMs: 0,
  });
  assert.equal(calls[0].url, `http://127.0.0.1:${port}/json/list`);
  assert.equal(calls[0].options.method, 'GET');
  assert.equal(calls[0].options.redirect, 'error');
  assert.deepEqual(controller.status(), {
    state: 'ready', reason: 'native-predictions-live', port,
    target: {id: 'main', type: 'page', url: 'app://-/index.html'},
    contextId: 7, attempts: 2, compatibility,
  });
  const socket = FakeWebSocket.instances[0];
  assert.equal(socket.url, target.webSocketDebuggerUrl);
  assert.deepEqual(socket.sent.map(item => item.id), [1, 2, 3, 4, 5, 6]);
  assert.equal(socket.sent.some(item => item.method === 'Page.reload'), false);
  const closed = controller.whenClosed();
  await controller.dispose();
  assert.equal(socket.closed, true);
  assert.equal(controller.status().state, 'disposed');
  assert.equal((await closed).state, 'disposed');
  assert.deepEqual(socket.sent.map(item => item.id), [1, 2, 3, 4, 5, 6, 7]);
});

test('launcher wait retries startup discovery and reports later disconnects', async () => {
  resetSocket((socket, message) => queueMicrotask(() => {
    if (message.method === 'Page.enable') return socket.reply({id: message.id, result: {}});
    if (message.method === 'Page.getFrameTree')
      return socket.reply({id: message.id, result: {frameTree: {frame: {id: 'frame-main'}}}});
    if (message.method === 'Runtime.enable') {
      socket.reply({method: 'Runtime.executionContextCreated', params: {context: {
        id: 13, auxData: {isDefault: true, frameId: 'frame-main'},
      }}});
      return socket.reply({id: message.id, result: {}});
    }
    if (message.method === 'Runtime.evaluate') {
      const value = message.params.expression.includes('runtime-bootstrapped')
        ? {ok: true, reason: 'runtime-bootstrapped'}
        : {ok: true, reason: 'native-predictions-live', compatibility};
      return socket.reply({id: message.id, result: {result: {type: 'object', value}}});
    }
    throw new Error(`Unexpected CDP method ${message.method}`);
  }));
  let discoveries = 0;
  const controller = await attachLiveControllerWhenReady({
    port,
    fetchImpl: async () => {
      discoveries++;
      if (discoveries === 1) throw new Error('not listening yet');
      if (discoveries === 2) return response([]);
      return response();
    },
    WebSocketImpl: FakeWebSocket,
    startupTimeoutMs: 500,
    startupRetryDelayMs: 1,
    discoveryTimeoutMs: 50,
    requestTimeoutMs: 100,
  });
  assert.equal(discoveries, 3);
  const socket = FakeWebSocket.instances[0];
  socket.close();
  const closed = await controller.whenClosed();
  assert.equal(closed.state, 'disconnected');
  assert.equal(closed.reason, 'cdp-disconnected');
});

test('CDP command errors close the socket and retain structured details', async () => {
  resetSocket((socket, message) => queueMicrotask(() => socket.reply({
    id: message.id,
    error: {code: -32601, message: 'untrusted renderer text: private-value'},
  })));
  await assert.rejects(attachLiveController({
    port,
    fetchImpl: async () => response(),
    WebSocketImpl: FakeWebSocket,
    requestTimeoutMs: 100,
    discoveryTimeoutMs: 100,
  }), error => {
    assert.ok(error instanceof LiveControllerError);
    assert.equal(error.code, 'cdp-command-error');
    assert.equal(error.details.method, 'Page.enable');
    assert.equal(error.details.code, -32601);
    const publicError = formatControllerError(error);
    assert.deepEqual(publicError.details, {phase: 'renderer', method: 'Page.enable'});
    assert.ok(!JSON.stringify(publicError).includes('private-value'));
    return true;
  });
  assert.equal(FakeWebSocket.instances[0].closed, true);
});

test('a renderer owner conflict fails closed without navigating the page', async () => {
  resetSocket((socket, message) => queueMicrotask(() => {
    if (message.method === 'Page.enable') return socket.reply({id: message.id, result: {}});
    if (message.method === 'Page.getFrameTree')
      return socket.reply({id: message.id, result: {frameTree: {frame: {id: 'frame-main'}}}});
    if (message.method === 'Runtime.enable') {
      socket.reply({method: 'Runtime.executionContextCreated', params: {context: {
        id: 9, auxData: {isDefault: true, frameId: 'frame-main'},
      }}});
      return socket.reply({id: message.id, result: {}});
    }
    if (message.method === 'Runtime.evaluate') return socket.reply({id: message.id, result: {result: {
      type: 'object', value: {ok: false, reason: 'prediction-owner-conflict'},
    }}});
    throw new Error(`Unexpected CDP method ${message.method}`);
  }));
  await assert.rejects(attachLiveController({
    port,
    fetchImpl: async () => response(),
    WebSocketImpl: FakeWebSocket,
    requestTimeoutMs: 100,
    discoveryTimeoutMs: 100,
  }), error => error.code === 'runtime-bootstrap-failed'
    && error.details.reason === 'prediction-owner-conflict');
  const socket = FakeWebSocket.instances[0];
  assert.equal(socket.closed, true);
  assert.equal(socket.sent.some(item => item.method === 'Page.reload'), false);
});

test('disconnect rejects an outstanding request', async () => {
  resetSocket(socket => queueMicrotask(() => socket.close()));
  await assert.rejects(attachLiveController({
    port,
    fetchImpl: async () => response(),
    WebSocketImpl: FakeWebSocket,
    requestTimeoutMs: 100,
    discoveryTimeoutMs: 100,
  }), error => error.code === 'cdp-disconnected');
});

function startupRenderer({contextDelayMs = 0, noContext = false, hangCommand, verify, probe} = {}) {
  const document = {readyState: 'complete', scripts: ['runtime-entry']};
  const calls = {verify: 0, cleanup: 0, probe: 0};
  const context = createContext({window: {document, __cockpitLivePredictions: {
    async probe() {
      calls.probe++;
      return await probe?.(calls.probe) ?? {ok: true, contract: 'codex-live-v4', profile: compatibility.profile};
    },
  }, __cockpitServiceRspack: {
    async verifyRequestedDocument() {
      calls.verify++;
      return {profile: compatibility.profile,
        ...(await verify?.(calls.verify) ?? {ok: true, reason: 'native-predictions-live'})};
    },
  }}});
  resetSocket((socket, message) => queueMicrotask(async () => {
    if (message.method === hangCommand) return;
    if (message.method === 'Page.enable') return socket.reply({id: message.id, result: {}});
    if (message.method === 'Page.getFrameTree')
      return socket.reply({id: message.id, result: {frameTree: {frame: {id: 'main-frame'}}}});
    if (message.method === 'Runtime.enable') {
      if (!noContext) setTimeout(() => {
        if (!socket.closed) socket.reply({method: 'Runtime.executionContextCreated', params: {context: {
          id: 17, auxData: {isDefault: true, frameId: 'main-frame'},
        }}});
      }, contextDelayMs);
      return socket.reply({id: message.id, result: {}});
    }
    assert.equal(message.method, 'Runtime.evaluate');
    const expression = message.params.expression;
    let value;
    if (expression.includes('runtime-bootstrapped')) value = {ok: true};
    else if (expression.includes('verifyRequestedDocument')) value = await runInContext(expression, context);
    else { calls.cleanup++; value = {ok: true, reason: 'disposed'}; }
    socket.reply({id: message.id, result: {result: {type: 'object', value}}});
  }));
  return {document, calls, context};
}

const startupOptions = {
  port, fetchImpl: async () => response(), WebSocketImpl: FakeWebSocket,
  startupTimeoutMs: 1000, requestTimeoutMs: 1000,
  discoveryTimeoutMs: 1000, retryDelayMs: 2,
};

test('startup waits for delayed context and document scripts without probing an incomplete document', async () => {
  const renderer = startupRenderer({contextDelayMs: 50, verify: () => {
    assert.equal(renderer.document.readyState, 'complete');
    assert.equal(renderer.document.scripts.length, 1);
    return {ok: true};
  }});
  renderer.document.readyState = 'loading';
  renderer.document.scripts = [];
  const timer = setTimeout(() => {
    renderer.document.scripts.push('runtime-entry');
    renderer.document.readyState = 'complete';
  }, 100);
  try {
    // The context arrives after the old per-request context timeout.
    const controller = await attachLiveControllerWhenReady({...startupOptions, requestTimeoutMs: 20});
    assert.equal(renderer.calls.verify, 1);
    assert.ok(controller.status().attempts > 1);
    await controller.dispose();
  } finally { clearTimeout(timer); }
});

test('startup editor readiness can exceed the old 40-attempt limit within the shared deadline', async () => {
  const renderer = startupRenderer({verify: count => count <= 45
    ? {ok: false, reason: 'prediction-editor-pending'} : {ok: true}});
  const controller = await attachLiveControllerWhenReady({...startupOptions, retryDelayMs: 0});
  assert.equal(renderer.calls.verify, 46);
  assert.equal(controller.status().attempts, 46);
  await controller.dispose();
});

test('startup deadline caps editor sleep and still dispatches rollback before closing', async () => {
  const renderer = startupRenderer({verify: () => ({ok: false, reason: 'prediction-editor-pending'})});
  const started = Date.now();
  await assert.rejects(attachLiveControllerWhenReady({
    ...startupOptions, startupTimeoutMs: 80, retryDelayMs: 5000,
  }), error => {
    assert.equal(error.code, 'startup-timeout');
    assert.deepEqual(formatControllerError(error).details,
      {phase: 'install', lastReason: 'prediction-editor-pending'});
    return true;
  });
  assert.ok(Date.now() - started < 500, 'did not wait the full 5000ms retry interval');
  assert.equal(renderer.calls.cleanup, 1);
  assert.equal(FakeWebSocket.instances[0].closed, true);
});

for (const [label, settings, phase, lastMethod] of [
  ['execution context', {noContext: true}, 'context', 'Runtime.enable'],
  ['CDP command', {hangCommand: 'Page.enable'}, 'renderer', 'Page.enable'],
]) {
  test(`startup deadline also bounds a stalled ${label}`, async () => {
    startupRenderer(settings);
    const started = Date.now();
    await assert.rejects(attachLiveControllerWhenReady({
      ...startupOptions, startupTimeoutMs: 200, requestTimeoutMs: 10000,
      // These fixtures stall before any runtime evaluation. Keep unrelated
      // disk preparation out of their deadline, especially in parallel runs.
      readFileImpl: async () => '/* runtime evaluation is unreachable */',
    }), error => error.code === 'startup-timeout' && error.details.phase === phase);
    assert.ok(Date.now() - started < 1000, 'startup budget bounded the 10000ms command timeout');
    assert.equal(FakeWebSocket.instances.length, 1, 'reached the selected CDP stall');
    const socket = FakeWebSocket.instances[0];
    assert.equal(socket.sent.at(-1).method, lastMethod, 'stalled in the intended phase');
    assert.equal(socket.closed, true);
  });
}

test('startup deadline bounds runtime-file preparation without opening a late socket', async () => {
  resetSocket(() => assert.fail('no socket should be opened'));
  const started = Date.now();
  await assert.rejects(attachLiveControllerWhenReady({
    ...startupOptions, startupTimeoutMs: 80, readFileImpl: () => new Promise(() => {}),
  }), error => error.code === 'startup-timeout');
  assert.ok(Date.now() - started < 500);
  assert.equal(FakeWebSocket.instances.length, 0);
});

test('discovery response-body waiting shares the startup deadline and aborts the fetch', async () => {
  resetSocket(() => assert.fail('no socket should be opened'));
  let signal;
  const started = Date.now();
  await assert.rejects(attachLiveControllerWhenReady({
    ...startupOptions, startupTimeoutMs: 80,
    fetchImpl: async (_url, options) => {
      signal = options.signal;
      await new Promise(resolve => setTimeout(resolve, 30));
      return {ok: true, text: () => new Promise(() => {})};
    },
  }), error => error.code === 'startup-timeout');
  // Promise.all's deadline and the response-body timer can fire in either order.
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(signal.aborted, true);
  assert.ok(Date.now() - started < 500);
  assert.equal(FakeWebSocket.instances.length, 0);
});

test('a socket which never opens is closed at the startup deadline', async () => {
  const sockets = [];
  class NeverOpens {
    constructor(url) { this.url = url; this.closed = false; this.closeCalls = 0; this.listeners = []; sockets.push(this); }
    addEventListener(name) { this.listeners.push(name); }
    removeEventListener() {}
    close() { this.closed = true; this.closeCalls++; }
  }
  const started = Date.now();
  await assert.rejects(attachLiveControllerWhenReady({
    ...startupOptions, startupTimeoutMs: 300, discoveryTimeoutMs: 10000, WebSocketImpl: NeverOpens,
    // Opening the socket is the behavior under test. Use an in-memory runtime
    // fixture so concurrent builds cannot consume the deadline on source I/O.
    readFileImpl: async () => '/* runtime evaluation is unreachable before socket open */',
  }), error => error.code === 'startup-timeout' && error.details.lastReason === 'websocket-timeout');
  assert.ok(Date.now() - started < 1500, 'startup budget bounded the 10000ms socket timeout');
  assert.equal(sockets.length, 1, 'reached exactly one socket-open attempt');
  const socket = sockets[0];
  assert.equal(socket.url, target.webSocketDebuggerUrl);
  assert.deepEqual(socket.listeners, ['open', 'error', 'close']);
  assert.equal(socket.closed, true);
  assert.equal(socket.closeCalls, 1, 'the timed-out socket was closed once');
});

test('asynchronous renderer readiness uses the launch budget instead of a new per-command timeout', async () => {
  startupRenderer({verify: async () => {
    await new Promise(resolve => setTimeout(resolve, 60));
    return {ok: true};
  }});
  const controller = await attachLiveControllerWhenReady({...startupOptions, requestTimeoutMs: 20});
  assert.equal(controller.status().state, 'ready');
  await controller.dispose();
});

test('a complete document with an incompatible entry fails immediately instead of consuming the readiness budget', async () => {
  const renderer = startupRenderer({verify: () => ({ok: false, reason: 'unsupported-entry'})});
  await assert.rejects(attachLiveControllerWhenReady(startupOptions), error =>
    error.code === 'prediction-install-failed' && error.details.reason === 'unsupported-entry'
      && formatControllerError(error).details.phase === 'install');
  assert.equal(renderer.calls.verify, 1);
  assert.equal(renderer.calls.cleanup, 1);
  assert.equal(FakeWebSocket.instances[0].closed, true);
});

test('a rejected native contract probe never calls the prediction installer', async () => {
  const renderer = startupRenderer({probe: () => ({ok: false, reason: 'prediction-native-service-contract'})});
  await assert.rejects(attachLiveControllerWhenReady(startupOptions), error =>
    error.code === 'prediction-install-failed' && error.details.reason === 'prediction-native-service-contract');
  assert.equal(renderer.calls.probe, 1);
  assert.equal(renderer.calls.verify, 0);
  assert.equal(renderer.calls.cleanup, 1);
  assert.equal(FakeWebSocket.instances[0].closed, true);
});

test('pending compatibility probes share startup retries before installing once', async () => {
  const renderer = startupRenderer({probe: count => count < 3
    ? {ok: false, reason: 'prediction-editor-pending'}
    : {ok: true, contract: 'codex-live-v4', profile: compatibility.profile}});
  const controller = await attachLiveControllerWhenReady(startupOptions);
  assert.equal(renderer.calls.probe, 3);
  assert.equal(renderer.calls.verify, 1);
  assert.deepEqual(controller.status().compatibility, compatibility);
  await controller.dispose();
});

test('unknown probe contract and stalled probes cannot reach installation', async () => {
  let renderer = startupRenderer({probe: () => ({ok: true, contract: 'different-contract'})});
  await assert.rejects(attachLiveControllerWhenReady(startupOptions), error =>
    error.code === 'prediction-install-failed' && error.details.reason === 'prediction-probe-contract');
  assert.equal(renderer.calls.verify, 0);
  assert.equal(renderer.calls.cleanup, 1);
  renderer = startupRenderer({probe: () => new Promise(() => {})});
  await assert.rejects(attachLiveControllerWhenReady({...startupOptions, startupTimeoutMs: 80}), error =>
    error.code === 'startup-timeout');
  assert.equal(renderer.calls.verify, 0);
  assert.equal(renderer.calls.cleanup, 1);
  assert.equal(FakeWebSocket.instances[0].closed, true);
});

function bootstrapRenderer({dropFirstReply = false, brokenBootstrap, foreignOwner = false} = {}) {
  const previous = {nativePredictions: false};
  const context = createContext({
    document: {readyState: 'complete'}, disposeCalls: 0,
    __cockpitEnhancements: previous,
  });
  context.window = context;
  const sources = {
    'predictions.js': 'window.__cockpitNativePredictions = {runtime: {dispose() { window.disposeCalls++; }}};',
    'predictions_rspack.js': 'window.__cockpitPredictionRspack = {transform() {}};',
    'predictions_live.js': 'window.__cockpitLivePredictions = {version: "nextpromptlab-live-v4", probe() {return {ok:true,contract:"codex-live-v4",profile:"codex-26.1215"};}, install() {}};',
    'service_rspack.js': 'window.__cockpitServiceRspack = {verifyRequestedDocument() {return {ok:true,profile:"codex-26.1215"};}};',
  };
  if (brokenBootstrap === 'exception') sources['service_rspack.js'] = 'throw Error("broken runtime");';
  if (brokenBootstrap === 'incomplete') sources['service_rspack.js'] = '/* missing service */';
  if (brokenBootstrap === 'version') sources['predictions_live.js'] = 'window.__cockpitLivePredictions = {install() {}};';
  if (foreignOwner) {
    context.__nextPromptLabLiveController = {owner: 'another-controller'};
    runInContext(sources['predictions.js'], context);
  }
  let bootstraps = 0, cleanups = 0;
  resetSocket((socket, message) => queueMicrotask(async () => {
    if (message.method === 'Page.enable') return socket.reply({id: message.id, result: {}});
    if (message.method === 'Page.getFrameTree')
      return socket.reply({id: message.id, result: {frameTree: {frame: {id: 'main-frame'}}}});
    if (message.method === 'Runtime.enable') {
      socket.reply({method: 'Runtime.executionContextCreated', params: {context: {
        id: 19, auxData: {isDefault: true, frameId: 'main-frame'},
      }}});
      return socket.reply({id: message.id, result: {}});
    }
    assert.equal(message.method, 'Runtime.evaluate');
    const expression = message.params.expression;
    const isBootstrap = expression.includes('runtime-bootstrapped');
    if (isBootstrap) bootstraps++;
    else if (!expression.includes('verifyRequestedDocument')) cleanups++;
    try {
      // Execute the actual controller expressions so owner side effects happen
      // even when the corresponding CDP response is deliberately lost.
      const value = await runInContext(expression, context);
      if (isBootstrap && bootstraps === 1 && dropFirstReply) return;
      socket.reply({id: message.id, result: {result: {type: 'object', value}}});
    } catch (error) {
      socket.reply({id: message.id, result: {exceptionDetails: {text: error.message}}});
    }
  }));
  return {
    context, previous, cleanups: () => cleanups,
    readFileImpl: async url => sources[url.pathname.split('/').at(-1)],
  };
}

test('a lost bootstrap response is rolled back at the deadline so the next attach can succeed', async () => {
  const renderer = bootstrapRenderer({dropFirstReply: true});
  await assert.rejects(attachLiveControllerWhenReady({
    ...startupOptions, startupTimeoutMs: 80, readFileImpl: renderer.readFileImpl,
  }), error => error.code === 'startup-timeout');
  assert.equal(renderer.cleanups(), 1);
  assert.equal(renderer.context.disposeCalls, 1);
  assert.equal(renderer.context.__nextPromptLabLiveController, undefined);
  assert.equal(renderer.context.__cockpitEnhancements, renderer.previous);
  const controller = await attachLiveControllerWhenReady({...startupOptions, readFileImpl: renderer.readFileImpl});
  assert.equal(controller.status().state, 'ready');
  await controller.dispose();
  assert.equal(renderer.context.disposeCalls, 2);
  assert.equal(renderer.context.__nextPromptLabLiveController, undefined);
});

for (const [brokenBootstrap, code] of [
  ['exception', 'runtime-exception'], ['incomplete', 'runtime-bootstrap-failed'],
  ['version', 'runtime-bootstrap-failed'],
]) {
  test(`a bootstrap ${brokenBootstrap} restores the previous owner state`, async () => {
    const renderer = bootstrapRenderer({brokenBootstrap});
    await assert.rejects(attachLiveControllerWhenReady({...startupOptions, readFileImpl: renderer.readFileImpl}),
      error => error.code === code);
    assert.equal(renderer.cleanups(), 1);
    assert.equal(renderer.context.disposeCalls, 1);
    assert.equal(renderer.context.__nextPromptLabLiveController, undefined);
    assert.equal(renderer.context.__cockpitEnhancements, renderer.previous);
  });
}

test('cleanup after a foreign bootstrap owner conflict never disposes that runtime', async () => {
  const renderer = bootstrapRenderer({foreignOwner: true});
  const foreign = renderer.context.__nextPromptLabLiveController;
  await assert.rejects(attachLiveControllerWhenReady({...startupOptions, readFileImpl: renderer.readFileImpl}),
    error => error.code === 'runtime-bootstrap-failed' && error.details.reason === 'controller-conflict');
  assert.equal(renderer.cleanups(), 1);
  assert.equal(renderer.context.disposeCalls, 0);
  assert.equal(renderer.context.__nextPromptLabLiveController, foreign);
  assert.equal(renderer.context.__cockpitEnhancements, renderer.previous);
});

for (const [label, status, hasDispose] of [
  ['active', () => ({ready: true, inFlight: 0}), true],
  ['busy', () => ({ready: false, inFlight: 1}), true],
  ['unknown', () => undefined, true],
  ['status exception', () => {throw Error('status unavailable');}, true],
  ['missing disposal', () => ({ready: false, inFlight: 0}), false],
]) {
  test(`legacy runtime ${label} is rejected before claiming ownership`, async () => {
    const renderer = bootstrapRenderer();
    let legacyDisposals = 0;
    const legacy = {install() {}, ...(hasDispose ? {dispose() {legacyDisposals++;}} : {})};
    const native = {runtime: {status, dispose() {legacyDisposals++;}}};
    renderer.context.__cockpitLivePredictions = legacy;
    renderer.context.__cockpitNativePredictions = native;
    await assert.rejects(attachLiveControllerWhenReady({...startupOptions, readFileImpl: renderer.readFileImpl}),
      error => error.code === 'runtime-bootstrap-failed'
        && error.details.reason === 'runtime-version-conflict');
    assert.equal(legacyDisposals, 0);
    assert.equal(renderer.context.__nextPromptLabLiveController, undefined);
    assert.equal(renderer.context.__cockpitEnhancements, renderer.previous);
    assert.equal(renderer.context.__cockpitLivePredictions, legacy);
    assert.equal(renderer.context.__cockpitNativePredictions, native);
  });
}

test('an explicitly idle legacy runtime can be upgraded without restarting the renderer', async () => {
  const renderer = bootstrapRenderer();
  renderer.context.__cockpitLivePredictions = {install() {}, dispose() {}};
  renderer.context.__cockpitNativePredictions = {runtime: {status: () => ({ready: false, inFlight: 0})}};
  const controller = await attachLiveControllerWhenReady({...startupOptions, readFileImpl: renderer.readFileImpl});
  assert.equal(controller.status().state, 'ready');
  assert.equal(renderer.context.__cockpitLivePredictions.version, 'nextpromptlab-live-v4');
  await controller.dispose();
});

test('controller publishes the actual matched profile and restores the previous enhancement state', async () => {
  const renderer = startupRenderer({
    probe: () => ({ok: true, contract: 'codex-live-v4', profile: 'codex-26.1218'}),
    verify: () => ({ok: true, profile: 'codex-26.1218'}),
  });
  const controller = await attachLiveControllerWhenReady(startupOptions);
  assert.deepEqual(controller.status().compatibility,
    {state: 'verified', contract: 'codex-live-v4', profile: 'codex-26.1218'});
  assert.equal(renderer.calls.probe, 1);
  assert.equal(renderer.calls.verify, 1);
  await controller.dispose();
  assert.equal(renderer.calls.cleanup, 1);
});

test('bootstrap injects a frozen shared contract owned by the controller and restores the old value', async () => {
  const renderer = bootstrapRenderer();
  renderer.previous.predictionContracts = {old: true};
  const controller = await attachLiveControllerWhenReady({...startupOptions, readFileImpl: renderer.readFileImpl});
  const state = renderer.context.__cockpitEnhancements;
  assert.equal(typeof state.owner, 'string');
  assert.deepEqual(JSON.parse(JSON.stringify(state.predictionContracts)), predictionContracts);
  assert.equal(Object.isFrozen(state.predictionContracts), true);
  assert.equal(Object.isFrozen(state.predictionContracts.profiles[1].roles.gate), true);
  assert.equal(Object.isFrozen(state.predictionContracts.profiles[1].anchors.signal), true);
  await controller.dispose();
  assert.equal(renderer.context.__cockpitEnhancements, renderer.previous);
  assert.deepEqual(renderer.previous.predictionContracts, {old: true});
});

test('a profile changed between probe and installation is rejected and cleaned up', async () => {
  const renderer = startupRenderer({verify: () => ({ok: true, profile: 'codex-26.1218'})});
  await assert.rejects(attachLiveControllerWhenReady(startupOptions),
    error => error.code === 'prediction-install-failed' && error.details.reason === 'prediction-contract-changed');
  assert.equal(renderer.calls.cleanup, 1);
  assert.equal(FakeWebSocket.instances[0].closed, true);
});

test('an already active service retains the profile reported by its live runtime', async () => {
  const renderer = startupRenderer({verify: () => ({ok: true, profile: undefined})});
  renderer.context.window.__cockpitLivePredictions.status = () => ({profile: compatibility.profile});
  const controller = await attachLiveControllerWhenReady(startupOptions);
  assert.deepEqual(controller.status().compatibility, compatibility);
  await controller.dispose();
  assert.equal(renderer.calls.cleanup, 1);
});

test('an unknown compatibility profile cannot be reported as ready', async () => {
  const renderer = startupRenderer({
    probe: () => ({ok: true, contract: 'codex-live-v4', profile: 'codex-unknown'}),
    verify: () => ({ok: true, profile: 'codex-unknown'}),
  });
  await assert.rejects(attachLiveControllerWhenReady(startupOptions),
    error => error.code === 'prediction-compatibility-failed');
  assert.equal(renderer.calls.cleanup, 1);
  assert.equal(FakeWebSocket.instances[0].closed, true);
});

test('shared contract schema rejects incomplete, ambiguous and executable mappings', () => {
  assert.equal(validatePredictionContracts(predictionContracts), predictionContracts);
  for (const change of [
    value => { value.schemaVersion = 2; },
    value => { value.runtime.moduleId = 'other'; },
    value => { value.profiles = []; },
    value => { value.profiles.push(structuredClone(value.profiles[0])); },
    value => { value.profiles[0].roles.extra = {module: 'other', export: 'J'}; },
    value => { delete value.profiles[0].roles.gate; },
    value => { value.profiles[0].roles.gate.module = 'window.alert(1)'; },
    value => { value.profiles[0].roles.gate.export = 'x.y'; },
    value => { value.profiles[0].roles.gate.module = value.profiles[0].roles.signal.module; },
    value => { value.profiles[0].anchors.signal = ['appServices.cumberbatch']; },
    value => { value.profiles[1].startup = {rootModule: 'yCWC'}; },
  ]) {
    const data = structuredClone(predictionContracts);
    change(data);
    assert.throws(() => validatePredictionContracts(data), error => error.code === 'prediction-contracts-invalid');
  }
});

