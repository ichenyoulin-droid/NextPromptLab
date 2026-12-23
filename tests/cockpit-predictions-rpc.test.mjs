import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('../runtime/cockpit/predictions.js', import.meta.url), 'utf8');
const target = { hostId: 'local', threadId: 'thread', latestTurnId: 'turn', generationTrigger: 'live' };
const result = { responseId: 'response', sourceTurnId: 'turn', text: '{"suggestion":"Show the diff"}' };

function renderer(sampleViaManager = true) {
  const calls = [];
  const bridge = [];
  const sample = Promise.withResolvers();
  let released = 0;
  let notify;
  let receive;
  const state = { auth: 'apikey', provider: 'custom', enabled: true, attached: true };
  const manager = {
    getAuthMethod: () => state.auth,
    getFollowUpContext: () => ({ modelProvider: state.provider }),
    getLatestTurnId: () => target.latestTurnId,
    getCachedConversationMetadata: () => ({ latestTurnId: target.latestTurnId, historyAttached: state.attached }),
    subscribe(spec) {
      if (spec.type === 'notification') notify = spec.listener;
      return { [Symbol.dispose]() {} };
    },
    sendRequest(method, params, options) {
      calls.push({ method, params, options });
      if (method === 'thread/resume') return {
        model: 'current-model', modelProvider: state.provider,
        thread: { id: target.threadId, status: { type: 'idle' } },
      };
      if (method !== 'thread/sample' || 'requestId' in options) throw Error('Unexpected manager request');
      return Object.assign(sample.promise, { [Symbol.dispose]() { released++; } });
    },
  };
  const config = { nativePredictions: true, apiKeyAuthVerified: true, apiService: false };
  const window = {
    __cockpitEnhancements: config,
    crypto: { randomUUID: () => 'sample' },
    addEventListener: (_name, fn) => { receive = fn; },
    removeEventListener() {},
    electronBridge: { sendMessageFromView(message) {
      bridge.push(message);
      if (sampleViaManager) throw Error('Legacy IPC unsupported');
      receive({ data: { type: 'mcp-response', hostId: 'local', message: { id: message.request.id, result } } });
    } },
  };
  runInNewContext(source, { window, Symbol, DOMException, AbortController, setTimeout, clearTimeout });
  const api = window.__cockpitNativePredictions;
  api.runtime.register({ managerForHost: () => manager, nativeEnabled: () => state.enabled, sampleViaManager });
  api.setReady(true);
  const service = api.runtime.serviceFor({}, 'local');
  const request = (overrides = {}) => service.requestUserMessagePrediction({ ...target, ...overrides });
  return { window, request, calls, bridge, config, state, sample, runtime: api.runtime, released: () => released,
    notify: message => notify(message) };
}

test('unified desktop uses the manager once for concurrent live and catch-up samples', async () => {
  const env = renderer();
  const pending = env.request();
  assert.equal(env.request({ generationTrigger: 'catch_up' }), pending);
  env.sample.resolve(result);
  assert.equal((await pending).text, 'Show the diff');
  assert.equal((await env.request()).responseId, result.responseId);
  assert.deepEqual(env.calls.map(call => call.method), ['thread/resume', 'thread/sample']);
  const { params, options } = env.calls[1];
  assert.equal(params.threadId, target.threadId);
  assert.equal(params.expectedTurnId, target.latestTurnId);
  assert.equal(params.disableMcp, true);
  assert.equal(params.turnTrigger, 'composer_predictions');
  assert.equal(params.threadSource, 'composer_predictions');
  assert.equal(options.coalesce, false);
  assert.equal(options.priority, 'background');
  assert.equal('requestId' in options, false);
  assert.equal(env.released(), 1);
  assert.equal(env.bridge.length, 0);
});

test('a new turn releases the pending RPC, discards late results and sends no guessed cancellation ID', async () => {
  const env = renderer();
  const pending = env.request();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(env.calls.at(-1)?.method, 'thread/sample');
  env.notify({ method: 'turn/started', params: { threadId: 'other' } });
  assert.equal(env.released(), 0);
  env.notify({ method: 'turn/started', params: { threadId: target.threadId } });
  assert.equal(await pending, null);
  env.sample.resolve(result);
  assert.equal(env.released(), 1);
  assert.equal(env.runtime.status().completed, 0);
  assert.equal(env.runtime.status().inFlight, 0);
  assert.deepEqual(env.calls.map(call => call.method), ['thread/resume', 'thread/sample']);
  assert.equal(env.bridge.length, 0);
});

test('a failed manager sample never retries using the bridge or on refocus', async () => {
  const env = renderer();
  const pending = env.request();
  await new Promise(resolve => setImmediate(resolve));
  env.sample.reject(Error('Unavailable'));
  assert.equal(await pending, null);
  assert.equal(await env.request(), null);
  assert.equal(env.calls.length, 2);
  assert.equal(env.released(), 1);
  assert.equal(env.bridge.length, 0);
});

test('manager transport respects native preference, local history and API route checks', async () => {
  const env = renderer();
  assert.equal(await env.request({ hostId: 'remote' }), null);
  env.state.enabled = false;
  assert.equal(await env.request(), null);
  env.state.enabled = true;
  env.state.attached = false;
  assert.equal(await env.request(), null);
  env.state.attached = true;
  env.state.auth = 'chatgpt';
  assert.equal(await env.request(), null);
  assert.equal(env.calls.length, 0);
  env.config.apiService = true;
  env.config.apiKeyAuthVerified = false;
  assert.equal(await env.request(), null);
  assert.deepEqual(env.calls.map(call => call.method), ['thread/resume']);
  assert.equal(env.bridge.length, 0);
});

test('legacy registration still obtains the response from Electron IPC', async () => {
  const env = renderer(false);
  assert.equal((await env.request()).text, 'Show the diff');
  assert.deepEqual(env.calls.map(call => call.method), ['thread/resume']);
  assert.equal(env.bridge.length, 1);
  assert.equal(env.bridge[0].request.method, 'thread/sample');
});

test('runtime disposal revokes live page hooks and cancels the current RPC', async () => {
  const env = renderer();
  let restored = false;
  env.window.__cockpitLivePredictions = { dispose() { restored = true; } };
  const pending = env.request();
  await new Promise(resolve => setImmediate(resolve));
  env.runtime.dispose();
  assert.equal(restored, true);
  assert.equal(env.runtime.status().ready, false);
  assert.equal(await pending, null);
  assert.equal(env.released(), 1);
});

// This clock advances timers and promise continuations without wall-clock waits.
async function flushMicrotasks() {
  for (let index = 0; index < 100; index++) await Promise.resolve();
}

function virtualClock() {
  let now = 1000;
  let nextId = 0;
  const timers = new Map();
  class ClockDate extends Date {
    constructor(...args) { super(...(args.length ? args : [now])); }
    static now() { return now; }
  }
  return {
    Date: ClockDate,
    now: () => now,
    pending: () => timers.size,
    setTimeout(callback, delay = 0, ...args) {
      const id = ++nextId;
      timers.set(id, { at: now + Number(delay), callback: () => callback(...args) });
      return id;
    },
    clearTimeout(id) { timers.delete(id); },
    async tick(duration) {
      await flushMicrotasks();
      const end = now + duration;
      for (;;) {
        const due = [...timers.entries()].filter(([, timer]) => timer.at <= end)
          .sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
        if (!due) break;
        const [id, timer] = due;
        now = timer.at;
        timers.delete(id);
        timer.callback();
        await flushMicrotasks();
      }
      now = end;
      await flushMicrotasks();
    },
  };
}

const recoveryTarget = {
  hostId: 'local', threadId: 'diagnostic-thread-secret',
  latestTurnId: 'diagnostic-turn-secret', generationTrigger: 'live',
};
const recoveryResult = {
  responseId: 'diagnostic-response-secret', sourceTurnId: recoveryTarget.latestTurnId,
  text: '{"suggestion":"SYNTHETIC_SUGGESTION_DO_NOT_LOG"}',
};
const transient = (fields = { status: 503 }) => Object.assign(new Error(
  'SYNTHETIC_TOKEN_SHOULD_NOT_ESCAPE https://private.invalid/rpc?key=TEST-SECRET',
), fields);

function recoveryRenderer(script = {}) {
  const clock = virtualClock();
  const calls = [];
  const handles = [];
  const events = [];
  const watchers = new Set();
  const notifications = new Set();
  const cursor = new Map();
  const state = {
    enabled: true, auth: 'apikey', provider: 'custom', attached: true,
    latestTurnId: recoveryTarget.latestTurnId,
  };
  let observations = 0;
  let preferencesRead = 0;
  const manager = {
    getAuthMethod() { observations++; return state.auth; },
    getFollowUpContext() { observations++; return { modelProvider: state.provider }; },
    getLatestTurnId() { observations++; return state.latestTurnId; },
    getCachedConversationMetadata() {
      observations++;
      return { latestTurnId: state.latestTurnId, historyAttached: state.attached };
    },
    subscribe(spec) {
      if (spec.type === 'notification') notifications.add(spec.listener);
      return { [Symbol.dispose]() { notifications.delete(spec.listener); } };
    },
    sendRequest(method, params, options) {
      if (!['thread/resume', 'thread/sample'].includes(method))
        throw Error(`Unexpected recovery RPC: ${method}`);
      const deferred = Promise.withResolvers();
      const index = (cursor.get(method) ?? 0);
      cursor.set(method, index + 1);
      const handle = { method, index, released: 0, ...deferred };
      Object.defineProperty(handle.promise, Symbol.dispose, { value() {
        handle.released++;
        events.push(`release:${method}:${index}`);
      } });
      handles.push(handle);
      calls.push({ method, params, options, at: clock.now() });
      events.push(`request:${method}:${index}`);
      const step = script[method]?.[index] ?? { result: method === 'thread/resume' ? {
        model: 'current-model', modelProvider: state.provider,
        thread: { id: recoveryTarget.threadId, status: { type: 'idle' } },
      } : recoveryResult };
      if (!step.hold) Promise.resolve().then(() => {
        if (Object.hasOwn(step, 'error')) deferred.reject(step.error);
        else deferred.resolve(step.result);
      });
      return handle.promise;
    },
  };
  const config = {
    owner: 'synthetic-owner-a', nativePredictions: true,
    apiKeyAuthVerified: true, apiService: false,
  };
  const window = {
    __cockpitEnhancements: config,
    crypto: { randomUUID: () => 'synthetic-sample-id' },
    addEventListener() {}, removeEventListener() {},
    electronBridge: { sendMessageFromView() { throw Error('Manager retry must not use IPC'); } },
  };
  runInNewContext(source, {
    window, Symbol, DOMException, AbortController,
    Date: clock.Date, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
  });
  const api = window.__cockpitNativePredictions;
  const scope = { watch(callback) {
    watchers.add(callback);
    callback(scope);
    return () => watchers.delete(callback);
  } };
  api.runtime.register({
    managerForHost: () => manager,
    nativeEnabled: () => { preferencesRead++; return state.enabled; },
    sampleViaManager: true,
  });
  api.setReady(true);
  const service = api.runtime.serviceFor(scope, 'local');
  return {
    api, runtime: api.runtime, clock, calls, handles, events, state, window, config,
    request: (overrides = {}) => service.requestUserMessagePrediction({ ...recoveryTarget, ...overrides }),
    inspect: (overrides = {}) => api.runtime.inspectTarget({ ...recoveryTarget, ...overrides }),
    count: method => calls.filter(call => call.method === method).length,
    notify: message => { for (const callback of notifications) callback(message); },
    setEnabled(value) { state.enabled = value; for (const callback of [...watchers]) callback(scope); },
    sideEffects: () => ({
      calls: calls.length, observations, preferencesRead,
      timers: clock.pending(), watchers: watchers.size, handles: handles.length,
    }),
  };
}

test('recovery runtime advertises v4 and target inspection is read-only before a request', () => {
  const env = recoveryRenderer();
  assert.equal(env.api.version, 'cockpit-native-predictions-v4');
  assert.equal(typeof env.runtime.inspectTarget, 'function');
  const before = env.sideEffects();
  const valid = env.inspect();
  assert.equal(valid.state, 'uncached');
  assert.equal(valid.kind, 'none');
  assert.equal(env.inspect({ hostId: 'remote' }).state, 'invalid');
  assert.equal(env.inspect({ threadId: '' }).state, 'invalid');
  assert.deepEqual(env.sideEffects(), before);
});

test('sample 503 retries once inside the original promise, releases first and coalesces refocus', async () => {
  const env = recoveryRenderer({ 'thread/sample': [{ error: transient() }, { result: recoveryResult }] });
  const pending = env.request();
  await flushMicrotasks();
  assert.equal(env.request({ generationTrigger: 'catch_up' }), pending);
  assert.equal(env.count('thread/sample'), 1);
  assert.equal(env.handles.find(handle => handle.method === 'thread/sample').released, 1);
  await env.clock.tick(999);
  assert.equal(env.count('thread/sample'), 1);
  await env.clock.tick(1);
  assert.equal((await pending)?.text, 'SYNTHETIC_SUGGESTION_DO_NOT_LOG');
  assert.equal(env.count('thread/sample'), 2);
  assert.equal(env.count('thread/resume'), 1);
  assert.ok(env.events.indexOf('release:thread/sample:0') < env.events.indexOf('request:thread/sample:1'));
  assert.ok(env.handles.every(handle => handle.released === 1));
  assert.equal(env.inspect().state, 'cached-result');
  assert.equal(env.inspect().kind, 'success');
  assert.equal(env.inspect().attempts, 2);
  assert.equal((await env.request()).responseId, recoveryResult.responseId);
  assert.equal(env.calls.length, 3);
});

test('resume and sample share one additional-attempt budget per job', async () => {
  const env = recoveryRenderer({
    'thread/resume': [{ error: transient({ status: 502 }) }],
    'thread/sample': [{ error: transient({ status: 503 }) }],
  });
  const pending = env.request();
  await flushMicrotasks();
  assert.equal(env.count('thread/resume'), 1);
  assert.equal(env.handles[0].released, 1);
  await env.clock.tick(1000);
  assert.equal(await pending, null);
  await env.clock.tick(10000);
  assert.equal(env.count('thread/resume'), 2);
  assert.equal(env.count('thread/sample'), 1);
  assert.ok(env.handles.every(handle => handle.released === 1));
  const diagnostic = env.inspect();
  assert.equal(diagnostic.state, 'cached-failure');
  assert.equal(diagnostic.kind, 'transient-rpc');
  assert.equal(diagnostic.stage, 'sample');
  assert.equal(diagnostic.attempts, 2);
});

test('two transient failures cool down for 30 seconds and only a later native call starts a new job', async () => {
  const env = recoveryRenderer({ 'thread/sample': [{ error: transient() }, { error: transient() }] });
  const pending = env.request();
  await flushMicrotasks();
  await env.clock.tick(1000);
  assert.equal(await pending, null);
  assert.equal(env.count('thread/sample'), 2);
  assert.equal(env.inspect().state, 'cached-failure');
  assert.equal(env.inspect().retryable, false);
  assert.equal(env.inspect().cooldownRemainingMs, 30000);
  assert.equal(await env.request({ generationTrigger: 'catch_up' }), null);
  assert.equal(env.count('thread/sample'), 2);
  await env.clock.tick(29999);
  assert.equal(env.inspect().cooldownRemainingMs, 1);
  assert.equal(env.inspect().retryable, false);
  await env.clock.tick(1);
  assert.equal(env.count('thread/sample'), 2, 'cooldown has no background retry');
  assert.equal(env.inspect().retryable, true);
  assert.equal(env.inspect().cooldownRemainingMs, 0);
  assert.equal((await env.request())?.responseId, recoveryResult.responseId);
  assert.equal(env.count('thread/sample'), 3);
  assert.equal(env.count('thread/resume'), 2);
  assert.equal(env.inspect().state, 'cached-result');
});

for (const fields of [
  { status: 502 }, { status: 503 }, { status: 504 }, { status: 408 }, { status: 429 },
  { code: 'ECONNRESET' }, { code: 'ETIMEDOUT' },
]) {
  test(`explicit transient RPC ${JSON.stringify(fields)} permits one delayed retry`, async () => {
    const env = recoveryRenderer({ 'thread/sample': [{ error: transient(fields) }] });
    const pending = env.request();
    await flushMicrotasks();
    assert.equal(env.count('thread/sample'), 1);
    await env.clock.tick(1000);
    assert.equal((await pending)?.responseId, recoveryResult.responseId);
    assert.equal(env.count('thread/sample'), 2);
    assert.equal(env.inspect().attempts, 2);
  });
}

for (const [label, error] of [
  ['authentication 401 overrides a transport code', transient({ status: 401, code: 'ECONNRESET' })],
  ['authorization 403 overrides a transport code', transient({ status: 403, code: 'ETIMEDOUT' })],
  ['unsupported capability', transient({ code: -32601 })],
  ['unknown plain error', Error('Unavailable')],
]) {
  test(`${label} is cached without automatic or post-cooldown retry`, async () => {
    const env = recoveryRenderer({ 'thread/sample': [{ error }] });
    assert.equal(await env.request(), null);
    assert.equal(env.count('thread/sample'), 1);
    const diagnostic = env.inspect();
    assert.equal(diagnostic.state, 'cached-failure');
    assert.notEqual(diagnostic.kind, 'transient-rpc');
    assert.equal(diagnostic.retryable, false);
    await env.clock.tick(60000);
    assert.equal(await env.request(), null);
    assert.equal(env.count('thread/sample'), 1);
    assert.equal(env.inspect().retryable, false);
  });
}

for (const [label, sampled] of [
  ['missing response ID', { ...recoveryResult, responseId: '' }],
  ['wrong source turn', { ...recoveryResult, sourceTurnId: 'different-turn' }],
  ['invalid JSON', { ...recoveryResult, text: 'not-json' }],
  ['extra JSON field', { ...recoveryResult, text: '{"suggestion":"value","extra":true}' }],
  ['non-string suggestion', { ...recoveryResult, text: '{"suggestion":42}' }],
]) {
  test(`malformed sample (${label}) is a contract failure, never an empty success or retry`, async () => {
    const env = recoveryRenderer({ 'thread/sample': [{ result: sampled }] });
    assert.equal(await env.request(), null);
    const diagnostic = env.inspect();
    assert.equal(diagnostic.state, 'cached-failure');
    assert.equal(diagnostic.kind, 'contract-error');
    assert.equal(diagnostic.stage, 'response-validation');
    assert.equal(diagnostic.retryable, false);
    await env.clock.tick(60000);
    assert.equal(await env.request(), null);
    assert.equal(env.count('thread/sample'), 1);
  });
}

test('a valid null suggestion stays cached as empty and does not receive a failure retry', async () => {
  const env = recoveryRenderer({ 'thread/sample': [{ result: { ...recoveryResult, text: '{"suggestion":null}' } }] });
  assert.equal(await env.request(), null);
  assert.equal(env.inspect().state, 'cached-empty');
  assert.equal(env.inspect().kind, 'empty');
  assert.equal(env.inspect().attempts, 1);
  assert.equal(env.inspect().retryable, false);
  await env.clock.tick(60000);
  assert.equal(await env.request(), null);
  assert.equal(env.count('thread/sample'), 1);
});

for (const [label, invalidate] of [
  ['native preference off', env => env.setEnabled(false)],
  ['owner replacement', env => { env.window.__cockpitEnhancements = { ...env.config, owner: 'synthetic-owner-b' }; }],
  ['new turn notification', env => env.notify({ method: 'turn/started', params: { threadId: recoveryTarget.threadId } })],
  ['latest source turn changed', env => { env.state.latestTurnId = 'new-turn'; }],
  ['authentication changed', env => { env.state.auth = 'chatgpt'; }],
  ['provider changed', env => { env.state.provider = 'other-provider'; }],
  ['generation revoked', env => env.api.setReady(false)],
  ['runtime disposed', env => env.runtime.dispose()],
]) {
  test(`${label} during retry delay prevents the second RPC`, async () => {
    const env = recoveryRenderer({ 'thread/sample': [{ error: transient() }] });
    const pending = env.request();
    await flushMicrotasks();
    assert.equal(env.count('thread/sample'), 1);
    assert.equal(env.inspect().state, 'in-flight');
    invalidate(env);
    await env.clock.tick(1000);
    assert.equal(await pending, null);
    assert.equal(env.count('thread/sample'), 1);
    assert.ok(env.handles.every(handle => handle.released === 1));
  });
}

test('a delayed retry retains the original 45-second total job deadline', async () => {
  const env = recoveryRenderer({ 'thread/sample': [{ hold: true }, { hold: true }] });
  let settled = false;
  const pending = env.request();
  pending.then(() => { settled = true; });
  await flushMicrotasks();
  await env.clock.tick(43000);
  env.handles.find(handle => handle.method === 'thread/sample').reject(transient());
  await flushMicrotasks();
  await env.clock.tick(1000);
  assert.equal(env.count('thread/sample'), 2);
  assert.equal(settled, false);
  await env.clock.tick(999);
  assert.equal(settled, false);
  await env.clock.tick(1);
  assert.equal(await pending, null);
  assert.equal(settled, true);
  assert.equal(env.runtime.status().inFlight, 0);
  assert.ok(env.handles.every(handle => handle.released === 1));
  assert.equal(env.clock.pending(), 0);
});

test('diagnostics identify transient RPC failures without exposing source IDs, suggestion text or private errors', async () => {
  const fields = { status: 503, code: 'ECONNRESET' };
  const env = recoveryRenderer({ 'thread/sample': [{ error: transient(fields) }, { error: transient(fields) }] });
  const pending = env.request();
  await flushMicrotasks();
  await env.clock.tick(1000);
  assert.equal(await pending, null);
  for (const diagnostic of [env.runtime.status(), env.inspect()]) {
    assert.equal(diagnostic.kind, 'transient-rpc');
    assert.equal(diagnostic.stage, 'sample');
    assert.equal(diagnostic.code, 'ECONNRESET');
    assert.equal(diagnostic.status, 503);
    assert.equal(diagnostic.attempts, 2);
    const serialized = JSON.stringify(diagnostic);
    for (const privateValue of [
      recoveryTarget.threadId, recoveryTarget.latestTurnId, recoveryResult.responseId,
      'SYNTHETIC_SUGGESTION_DO_NOT_LOG', 'SYNTHETIC_TOKEN_SHOULD_NOT_ESCAPE',
      'private.invalid', 'TEST-SECRET',
    ]) assert.equal(serialized.includes(privateValue), false, `diagnostics exposed ${privateValue}`);
  }
});

test('inspecting an in-flight target repeatedly neither sends requests nor changes subscriptions, timers or source reads', async () => {
  const env = recoveryRenderer({ 'thread/sample': [{ hold: true }] });
  const pending = env.request();
  await flushMicrotasks();
  const before = env.sideEffects();
  for (let index = 0; index < 10; index++) {
    assert.equal(env.inspect().state, 'in-flight');
    assert.equal(env.inspect().stage, 'sample');
  }
  assert.deepEqual(env.sideEffects(), before);
  env.runtime.dispose();
  assert.equal(await pending, null);
});

test('RPC boundary: a provider change while the first resume retries cancels before another RPC', async () => {
  const env = recoveryRenderer({ 'thread/resume': [{ error: transient({ status: 503 }) }] });
  const pending = env.request();
  await flushMicrotasks();
  assert.equal(env.count('thread/resume'), 1);
  assert.equal(env.count('thread/sample'), 0);
  env.state.provider = 'provider-after-resume-failure';
  await env.clock.tick(1000);
  assert.equal(env.count('thread/resume'), 1);
  assert.equal(env.count('thread/sample'), 0);
  assert.equal(await pending, null);
  assert.ok(env.handles.every(handle => handle.released === 1));
});

for (const fields of [
  { data: { code: 'ECONNRESET' } },
  { data: { statusCode: 503 } },
  { code: -32000, data: { status: 503 } },
]) {
  test(`RPC boundary: one-level data metadata ${JSON.stringify(fields)} permits one retry`, async () => {
    const env = recoveryRenderer({ 'thread/sample': [{ error: transient(fields) }] });
    const pending = env.request();
    await flushMicrotasks();
    await env.clock.tick(1000);
    assert.equal(env.count('thread/sample'), 2);
    assert.equal((await pending)?.responseId, recoveryResult.responseId);
    assert.equal(env.inspect().attempts, 2);
    assert.ok(env.handles.every(handle => handle.released === 1));
  });
}

for (const fields of [
  { code: 'ECONNRESET', data: { status: 401 } },
  { status: 503, data: { statusCode: 403 } },
  { code: 'ETIMEDOUT', data: { code: 'METHOD_NOT_FOUND' } },
]) {
  test(`RPC boundary: nested permanent metadata overrides outer transient metadata ${JSON.stringify(fields)}`, async () => {
    const env = recoveryRenderer({ 'thread/sample': [{ error: transient(fields) }] });
    const pending = env.request();
    await flushMicrotasks();
    await env.clock.tick(1000);
    assert.equal(env.count('thread/sample'), 1);
    assert.equal(await pending, null);
    assert.equal(env.inspect().state, 'cached-failure');
    assert.notEqual(env.inspect().kind, 'transient-rpc');
    assert.equal(env.inspect().retryable, false);
  });
}
