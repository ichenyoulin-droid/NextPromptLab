import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createContext, runInContext } from 'node:vm';

const dir = new URL('../runtime/cockpit/', import.meta.url);
const predictionContracts = JSON.parse(readFileSync(new URL('prediction-contracts.json', dir), 'utf8'));
const target = { hostId: 'local', threadId: 'thread', latestTurnId: 'turn', generationTrigger: 'live' };

function editorElement(scope, options = {}) {
  const editor = {
    isConnected: true, display: 'block', visibility: 'visible', width: 600, height: 40,
    __reactFiber$test: { tag: 10, memoizedProps: { value: scope } },
    getClientRects() { return [{ width: this.width, height: this.height }]; },
    contains(element) { return element?.parentElement === this; },
    ...options,
  };
  return editor;
}

function renderer(entry = 'app://-/assets/348410.4e0e650c98.js', profileId = 'codex-26.1215') {
  const scripts = [{ src: entry }];
  const imports = [];
  const calls = [];
  const nativeCalls = [];
  const state = { owner: 'test-owner', nativePredictions: true, apiKeyAuthVerified: true, apiService: false,
    predictionContracts: structuredClone(predictionContracts) };
  const profile = state.predictionContracts.profiles.find(value => value.id === profileId);
  const config = { flag: false, preference: true, auth: 'apikey', mounted: false, authReads: 0,
    scopeWrites: 0, managerLookups: 0, watchCalls: 0, inWatch: false };
  const flag = { resolve() {} }, enabled = {};
  const watchers = new Set(), microtasks = [];
  const runWatcher = watcher => {
    watcher.keys.clear();
    config.inWatch = true;
    try { watcher.callback({ get: (key, ...args) => { watcher.keys.add(key); return scope.get(key, ...args); } }); }
    finally { config.inWatch = false; }
  };
  const notify = key => {
    for (const watcher of [...watchers]) if (watcher.keys.has(key)) runWatcher(watcher);
  };
  const scope = {
    chain: new Map([['root', {}]]),
    watch(callback) {
      config.watchCalls++;
      const watcher = { callback, keys: new Set() };
      watchers.add(watcher);
      runWatcher(watcher);
      return () => watchers.delete(watcher);
    },
    get(key) {
      if (key === enabled) return config.flag && config.preference;
      if (key === flag) return config.flag;
      if (key === 'pref') return config.preference;
      throw Error('Unexpected signal');
    },
    set(key, id, value) {
      assert.equal(config.inWatch, false, 'native reactive effects are read-only');
      config.scopeWrites++;
      assert.equal(key, flag);
      assert.equal(id, '4290031608');
      const changed = config.flag !== value;
      config.flag = value;
      if (changed) notify(flag);
    },
  };
  const editor = editorElement(scope);
  const editors = [editor];
  const original = Object.assign(() => {}, {
    other: 42,
    isEnabledByRemoteConfig() { nativeCalls.push('enabled'); return true; },
    requestUserMessagePrediction(value) { nativeCalls.push(value); return { text: 'Native suggestion' }; },
  });
  const services = { cumberbatch: original };
  const manager = {
    getAuthMethod: () => { config.authReads++; return config.auth; },
    getFollowUpContext: () => ({ modelProvider: 'custom' }),
    getLatestTurnId: () => target.latestTurnId,
    getCachedConversationMetadata: () => ({ latestTurnId: target.latestTurnId, historyAttached: true }),
    subscribe() { return { [Symbol.dispose]() {} }; },
    sendRequest(method, params) {
      calls.push({ method, params });
      if (method === 'thread/resume') return {
        model: 'current-model', modelProvider: 'custom', thread: { id: target.threadId, status: { type: 'idle' } },
      };
      assert.equal(method, 'thread/sample');
      return { responseId: 'sample', sourceTurnId: target.latestTurnId, text: '{"suggestion":"Show the diff"}' };
    },
  };
  const values = { services, managerForHost: () => { config.managerLookups++; return manager; }, gate: flag,
    rootScope: { id: 'root' }, signal: enabled, read: (get, key) => get(key), settings: () => ({ enabled: 'pref' }) };
  const cached = Object.fromEntries(Object.entries(profile.roles)
    .map(([role, mapping]) => [mapping.module, { [mapping.export]: values[role] }]));
  const req = {
    j: '348410', c: Object.fromEntries(Object.entries(cached).map(([id, exports]) => [id, { exports }])),
    m: Object.fromEntries(Object.entries(profile.roles).map(([role, mapping]) =>
      [mapping.module, profile.anchors[role]?.join(' ') ?? 'known factory'])),
  };
  const context = createContext({
    Map, Symbol, setTimeout, clearTimeout, AbortController, DOMException,
    queueMicrotask: callback => microtasks.push(callback),
    __cockpitStartupPreload: { ok: false, reason: 'document-already-started' },
    __cockpitEnhancements: state,
    location: new URL('app://-/index.html'),
    document: {
      readyState: 'complete', scripts, activeElement: null,
      querySelectorAll: selector => selector.startsWith('.ProseMirror')
        ? (config.mounted ? editors : []) : [{ content: "script-src 'self'" }],
      querySelector: () => config.mounted ? editor : null,
    },
    getComputedStyle: element => ({ display: element.display, visibility: element.visibility }),
    loadEntry(url) { imports.push(url); assert.equal(url, entry); return { __webpack_require__: req }; },
    addEventListener() {}, removeEventListener() {},
  });
  context.window = context.top = context;
  const load = name => {
    const source = readFileSync(new URL(name + '.js', dir), 'utf8');
    runInContext(source.replaceAll('import(url)', 'loadEntry(url)'), context);
  };
  for (const name of ['predictions', 'predictions_live', 'service_rspack']) load(name);
  const verify = () => context.__cockpitServiceRspack.verifyRequestedDocument();
  const probe = () => context.__cockpitLivePredictions.probe(scripts.map(script => script.src));
  const nativeSetFlag = value => { config.flag = value; notify(flag); };
  const setPreference = value => { config.preference = value; notify('pref'); };
  const flushMicrotasks = () => {
    let count = 0;
    while (microtasks.length) { assert.ok(++count < 100, 'gate restoration does not spin'); microtasks.shift()(); }
  };
  return { config, services, original, state, verify, scripts, imports, editors, editor, scope,
    calls, nativeCalls, context, load, probe, req, profile, watchers, microtasks, nativeSetFlag, setPreference,
    flushMicrotasks, runtime: context.__cockpitNativePredictions.runtime };
}

test('late 26.1215 attach waits for the editor and restores the original service on detach', async () => {
  const env = renderer();
  assert.equal((await env.verify()).reason, 'prediction-editor-pending');
  assert.equal(env.runtime.status().ready, false);
  env.config.mounted = true;
  assert.equal((await env.verify()).reason, 'native-predictions-live');
  assert.equal(env.runtime.status().ready, true);
  assert.equal(env.config.flag, true);
  assert.equal(await env.services.cumberbatch.isEnabledByRemoteConfig(), true);
  assert.equal(env.services.cumberbatch.other, 42);
  env.runtime.dispose();
  assert.equal(env.config.flag, false);
  assert.equal(env.runtime.status().ready, false);
  assert.equal(env.services.cumberbatch, env.original);
});

test('late attach respects native preference and a preexisting flag', async () => {
  const env = renderer();
  env.config.mounted = true;
  env.config.preference = false;
  env.config.flag = true;
  assert.equal((await env.verify()).ok, true);
  assert.equal(env.config.preference, false);
  env.runtime.dispose();
  assert.equal(env.config.flag, true);
  assert.equal(env.services.cumberbatch, env.original);
});

test('custom provider with null authentication installs and samples through the existing manager', async () => {
  const env = renderer();
  env.config.mounted = true;
  env.config.auth = null;
  assert.equal((await env.verify()).reason, 'native-predictions-live');
  assert.equal(env.config.authReads, 0, 'installation does not query account authentication');
  assert.equal(env.runtime.status().ready, true);
  assert.equal(env.config.flag, true);
  assert.equal((await env.services.cumberbatch.requestUserMessagePrediction(target)).text, 'Show the diff');
  assert.deepEqual(env.calls.map(call => call.method), ['thread/resume', 'thread/sample']);
  assert.equal(env.config.authReads, 2, 'request routing and completion still use native manager authentication');
  env.runtime.dispose();
});

test('ChatGPT account installs and delegates requests to the original native service', async () => {
  const env = renderer();
  env.config.mounted = true;
  env.config.auth = 'chatgpt';
  assert.equal((await env.verify()).ok, true);
  assert.equal(env.config.authReads, 0);
  assert.equal(await env.services.cumberbatch.isEnabledByRemoteConfig(), true);
  assert.equal((await env.services.cumberbatch.requestUserMessagePrediction(target)).text, 'Native suggestion');
  assert.deepEqual(env.nativeCalls, ['enabled', target]);
  assert.equal(env.calls.length, 0, 'the adapter does not sample using the custom-provider path');
  env.runtime.dispose();
});

test('hidden and disconnected editors preceding the visible editor do not capture its scope', async () => {
  const env = renderer();
  env.config.mounted = true;
  const wrongScope = { ...env.scope, get() { throw Error('Hidden scope must not be read'); } };
  env.editors.unshift(editorElement(wrongScope, { width: 0, height: 0 }),
    editorElement(wrongScope, { visibility: 'hidden' }), editorElement(wrongScope, { isConnected: false }));
  assert.equal((await env.verify()).ok, true);
  assert.equal(env.config.flag, true);
  env.runtime.dispose();
});

test('multiple visible editors require focus and use the focused editor scope', async () => {
  const env = renderer();
  env.config.mounted = true;
  const second = editorElement({ ...env.scope, get() { throw Error('Unfocused scope must not be read'); } });
  env.editors.push(second);
  assert.equal((await env.verify()).reason, 'prediction-editor-ambiguous');
  assert.equal(env.services.cumberbatch, env.original);
  env.context.document.activeElement = { parentElement: env.editor };
  assert.equal((await env.verify()).ok, true);
  env.runtime.dispose();
});

test('an inactive legacy module is replaced in the existing document and reconnects without reload', async () => {
  const env = renderer();
  env.config.mounted = true;
  let disposed = 0;
  const legacy = { version: 'nextpromptlab-live-v3',
    install: () => ({ ok: false, reason: 'prediction-editor-pending' }), dispose() { disposed++; } };
  env.context.__cockpitLivePredictions = legacy;
  env.runtime.dispose();
  disposed = 0;
  env.load('predictions_live');
  assert.notEqual(env.context.__cockpitLivePredictions, legacy);
  assert.equal(env.context.__cockpitLivePredictions.version, 'nextpromptlab-live-v4');
  assert.equal(disposed, 1);
  env.config.auth = null;
  assert.equal((await env.verify()).ok, true);
  const active = env.context.__cockpitLivePredictions;
  env.load('predictions_live');
  assert.equal(env.context.__cockpitLivePredictions, active, 'reloading the same version is idempotent');
  env.runtime.dispose();
});

test('an active older module is left intact for the controller to report a version conflict', async () => {
  const env = renderer();
  env.config.mounted = true;
  assert.equal((await env.verify()).ok, true);
  const activeService = env.services.cumberbatch;
  const current = env.context.__cockpitLivePredictions;
  let disposed = 0;
  const older = { ...current, version: 'older', dispose() { disposed++; } };
  env.context.__cockpitLivePredictions = older;
  env.load('predictions_live');
  assert.equal(env.context.__cockpitLivePredictions, older);
  assert.equal(disposed, 0);
  assert.equal(env.services.cumberbatch, activeService);
  env.context.__cockpitLivePredictions = current;
  env.runtime.dispose();
});

test('26.1215 resolves just the runtime from 24 scripts, independent of the build hash', async () => {
  const entry = 'app://-/assets/348410.00c1bec4ea.js';
  const env = renderer(entry);
  env.config.mounted = true;
  for (let i = 0; i < 23; i++) env.scripts.unshift({ src: `app://-/assets/${i}.abcdef.js` });
  assert.equal((await env.verify()).reason, 'native-predictions-live');
  assert.deepEqual(env.imports, [entry]);
  assert.equal(env.runtime.status().ready, true);
  env.runtime.dispose();
});

test('a split manifest with a missing or ambiguous runtime never changes the service', async () => {
  const env = renderer();
  env.config.mounted = true;
  env.scripts.push({ src: 'app://-/assets/348410.abcdef.js' });
  for (let i = 0; i < 22; i++) env.scripts.push({ src: `app://-/assets/${i}.abcdef.js` });
  assert.equal((await env.verify()).ok, false);
  env.scripts.splice(0, 2);
  assert.equal((await env.verify()).ok, false);
  assert.deepEqual(env.imports, []);
  assert.equal(env.services.cumberbatch, env.original);
});

function assertUnchanged(env) {
  assert.equal(env.services.cumberbatch, env.original);
  assert.equal(env.runtime.status().ready, false);
  assert.equal(env.config.scopeWrites, 0);
  assert.equal(env.config.managerLookups, 0);
  assert.equal(env.config.authReads, 0);
  assert.deepEqual(env.calls, []);
  assert.deepEqual(env.nativeCalls, []);
  assert.equal(env.config.watchCalls, 0, 'read-only probes do not subscribe to the native graph');
  assert.equal(env.microtasks.length, 0);
}

test('compatibility probe reads contracts without enabling prediction or constructing a manager', async () => {
  const env = renderer();
  assert.equal((await env.probe()).reason, 'prediction-editor-pending');
  env.config.mounted = true;
  const result = await env.probe();
  assert.equal(result.ok, true);
  assert.equal(result.contract, 'codex-live-v4');
  assert.equal(result.profile, 'codex-26.1215');
  assert.equal(env.config.flag, false);
  assertUnchanged(env);
});

for (const method of ['isEnabledByRemoteConfig', 'requestUserMessagePrediction']) {
  test(`probe rejects missing native ${method} without any prediction side effect`, async () => {
    const env = renderer();
    env.config.mounted = true;
    delete env.original[method];
    assert.equal((await env.probe()).reason, 'prediction-native-service-contract');
    assert.equal((await env.verify()).reason, 'prediction-native-service-contract');
    assertUnchanged(env);
  });
}

test('probe rejects an ambiguous editor and invalid native signal without modifications', async () => {
  const env = renderer();
  env.config.mounted = true;
  env.editors.push(editorElement(env.scope));
  assert.equal((await env.probe()).reason, 'prediction-editor-ambiguous');
  assertUnchanged(env);
  env.editors.pop();
  env.config.preference = 'true';
  assert.equal((await env.probe()).reason, 'prediction-native-signal-contract');
  assertUnchanged(env);
});

test('install rechecks a native service changed after a successful compatibility probe', async () => {
  const env = renderer();
  env.config.mounted = true;
  assert.equal((await env.probe()).ok, true);
  env.original.requestUserMessagePrediction = undefined;
  assert.equal((await env.verify()).reason, 'prediction-native-service-contract');
  assertUnchanged(env);
});

test('missing cached module and nonwritable service contract stay disabled', async () => {
  const env = renderer();
  env.config.mounted = true;
  const gate = env.req.c.OMIV;
  delete env.req.c.OMIV;
  assert.equal((await env.probe()).ok, false);
  assertUnchanged(env);
  env.req.c.OMIV = gate;
  Object.defineProperty(env.services, 'cumberbatch', { value: env.original, writable: false });
  assert.equal((await env.probe()).ok, false);
  assertUnchanged(env);
});

for (const profile of predictionContracts.profiles) {
  test(`${profile.id} probes, samples and restores with its complete cached contract`, async () => {
    const env = renderer(undefined, profile.id);
    env.config.mounted = true;
    const probe = await env.probe();
    assert.equal(probe.ok, true);
    assert.equal(probe.profile, profile.id);
    assertUnchanged(env);
    const installed = await env.verify();
    assert.equal(installed.ok, true);
    assert.equal(installed.profile, profile.id);
    assert.equal(env.context.__cockpitLivePredictions.status().profile, profile.id);
    assert.equal((await env.services.cumberbatch.requestUserMessagePrediction(target)).text, 'Show the diff');
    assert.deepEqual(env.calls.map(call => call.method), ['thread/resume', 'thread/sample']);
    env.runtime.dispose();
    assert.equal(env.services.cumberbatch, env.original);
    assert.equal(env.config.flag, false);
    assert.equal(env.runtime.status().ready, false);
    assert.equal(env.context.__cockpitLivePredictions.status().profile, undefined);
  });
}

test('two complete cached contracts are rejected without choosing the first match', async () => {
  const env = renderer();
  env.config.mounted = true;
  const next = predictionContracts.profiles[1];
  for (const [role, mapping] of Object.entries(next.roles)) {
    const old = env.profile.roles[role];
    env.req.c[mapping.module] = env.req.c[old.module];
    env.req.m[mapping.module] = env.req.m[old.module];
  }
  assert.equal((await env.probe()).reason, 'prediction-contract-ambiguous');
  assert.equal((await env.verify()).reason, 'prediction-contract-ambiguous');
  assertUnchanged(env);
});

test('partial profiles cannot be combined and unloaded modules stay uninitialized', async () => {
  const env = renderer();
  env.config.mounted = true;
  const next = predictionContracts.profiles[1];
  const oldGate = env.profile.roles.gate.module, newGate = next.roles.gate.module;
  env.req.c[newGate] = env.req.c[oldGate];
  env.req.m[newGate] = env.req.m[oldGate];
  delete env.req.c[oldGate];
  for (const mapping of Object.values(next.roles)) {
    if (mapping.module !== newGate) env.req.m[mapping.module] = () => {
      throw Error('An uninitialized native factory must never execute');
    };
  }
  assert.equal((await env.probe()).ok, false);
  assert.equal((await env.verify()).ok, false);
  assert.equal(Object.keys(env.req.c).length, 7);
  assertUnchanged(env);
});

test('factory anchors and exported names must both match the selected profile', async () => {
  const env = renderer(undefined, 'codex-26.1218');
  env.config.mounted = true;
  const signal = env.profile.roles.signal;
  const factory = env.req.m[signal.module];
  env.req.m[signal.module] = 'different feature';
  assert.equal((await env.probe()).ok, false);
  env.req.m[signal.module] = factory;
  env.req.c[signal.module].exports = { unknown: {} };
  assert.equal((await env.probe()).ok, false);
  assertUnchanged(env);
});

test('changed cached mapping after a successful probe is checked again before installation', async () => {
  const env = renderer(undefined, 'codex-26.1218');
  env.config.mounted = true;
  assert.equal((await env.probe()).ok, true);
  delete env.req.c[env.profile.roles.managerForHost.module];
  assert.equal((await env.verify()).ok, false);
  assertUnchanged(env);
});

test('changing the owner contract object during entry import stops probe and installation', async () => {
  for (const action of ['probe', 'verify']) {
    const env = renderer();
    env.config.mounted = true;
    const pending = env[action]();
    env.state.predictionContracts = structuredClone(predictionContracts);
    assert.equal((await pending).reason, 'prediction-owner-changed');
    assertUnchanged(env);
  }
});

test('missing or malformed contract data does not infer a profile from matching modules', async () => {
  const env = renderer();
  env.config.mounted = true;
  delete env.state.predictionContracts;
  assert.equal((await env.probe()).ok, false);
  env.state.predictionContracts = structuredClone(predictionContracts);
  env.state.predictionContracts.profiles[0].anchors.signal = [];
  assert.equal((await env.verify()).ok, false);
  assertUnchanged(env);
});

for (const profile of predictionContracts.profiles) {
  test(`${profile.id} repairs later native gate resets outside the reactive effect`, async () => {
    const env = renderer(undefined, profile.id);
    env.config.mounted = true;
    assert.equal((await env.verify()).ok, true);
    assert.equal(env.watchers.size, 1);
    const writes = env.config.scopeWrites;
    env.nativeSetFlag(false);
    env.nativeSetFlag(false);
    assert.equal(env.config.flag, false, 'the native observer never writes synchronously');
    assert.equal(env.microtasks.length, 1, 'repeated notifications share one queued repair');
    assert.equal(env.config.scopeWrites, writes);
    env.flushMicrotasks();
    assert.equal(env.config.flag, true);
    assert.equal(env.config.scopeWrites, writes + 1);
    assert.equal(env.microtasks.length, 0);
    assert.deepEqual(env.calls, [], 'gate maintenance does not send predictions itself');
    env.nativeSetFlag(false);
    env.flushMicrotasks();
    assert.equal(env.config.flag, true, 'the subscription survives subsequent native refreshes');
    env.runtime.dispose();
    assert.equal(env.watchers.size, 0);
    assert.equal(env.config.flag, false);
    assert.equal(env.services.cumberbatch, env.original);
  });
}

test('gate maintenance preserves a disabled user preference and never samples while it is disabled', async () => {
  const env = renderer(undefined, 'codex-26.1218');
  env.config.mounted = true;
  assert.equal((await env.verify()).ok, true);
  env.nativeSetFlag(false);
  env.setPreference(false);
  env.flushMicrotasks();
  assert.equal(env.config.flag, true);
  assert.equal(env.config.preference, false);
  assert.equal(env.scope.get(env.req.c[env.profile.roles.signal.module].exports.S), false);
  assert.equal(await env.services.cumberbatch.requestUserMessagePrediction(target), null);
  assert.deepEqual(env.calls, []);
  env.runtime.dispose();
  assert.equal(env.config.preference, false);
  assert.equal(env.watchers.size, 0);
});

test('dispose cancels the native subscription and invalidates queued and already captured callbacks', async () => {
  const env = renderer();
  env.config.mounted = true;
  assert.equal((await env.verify()).ok, true);
  const callback = [...env.watchers][0].callback;
  env.nativeSetFlag(false);
  assert.equal(env.microtasks.length, 1);
  env.runtime.dispose();
  const writes = env.config.scopeWrites;
  assert.equal(env.watchers.size, 0);
  env.flushMicrotasks();
  callback({get: env.scope.get.bind(env.scope)});
  env.nativeSetFlag(false);
  assert.equal(env.microtasks.length, 0);
  assert.equal(env.config.scopeWrites, writes);
  assert.equal(env.config.flag, false);
  assert.equal(env.runtime.status().ready, false);
  assert.equal(env.services.cumberbatch, env.original);
});

test('a disposed installation cannot repair the gate after another installation takes ownership', async () => {
  const env = renderer();
  env.config.mounted = true;
  assert.equal((await env.verify()).ok, true);
  env.nativeSetFlag(false);
  env.runtime.dispose();
  env.state.nativePredictionPatchState = 'pending';
  assert.equal((await env.verify()).ok, true);
  env.nativeSetFlag(false);
  assert.equal(env.microtasks.length, 2, 'one stale callback and one current callback are queued');
  const writes = env.config.scopeWrites;
  env.flushMicrotasks();
  assert.equal(env.config.scopeWrites, writes + 1);
  assert.equal(env.watchers.size, 1);
  env.runtime.dispose();
});

for (const [name, replace] of [
  ['enhancement object', env => { env.context.__cockpitEnhancements = {...env.state}; }],
  ['owner identity', env => { env.state.owner = 'another-owner'; }],
  ['controller owner', env => { env.context.__nextPromptLabLiveController = {owner: 'another-controller'}; }],
  ['contract object', env => { env.state.predictionContracts = structuredClone(predictionContracts); }],
  ['service proxy', env => { env.services.cumberbatch = {...env.original}; }],
  ['native services container', env => {
    const mapping = env.profile.roles.services;
    env.req.c[mapping.module].exports[mapping.export] = {cumberbatch: {...env.original}};
  }],
  ['native API instance', env => { env.context.__cockpitNativePredictions = {...env.context.__cockpitNativePredictions}; }],
  ['runtime readiness', env => { env.context.__cockpitNativePredictions.setReady(false); }],
  ['runtime enablement', env => { env.state.nativePredictions = false; }],
]) {
  test(`a changed ${name} prevents queued and subsequent gate repairs`, async () => {
    const env = renderer(undefined, 'codex-26.1218');
    env.config.mounted = true;
    assert.equal((await env.verify()).ok, true);
    env.nativeSetFlag(false);
    const writes = env.config.scopeWrites;
    replace(env);
    env.flushMicrotasks();
    env.nativeSetFlag(false);
    assert.equal(env.microtasks.length, 0);
    assert.equal(env.config.scopeWrites, writes);
    assert.equal(env.config.flag, false);
    env.runtime.dispose();
    assert.equal(env.watchers.size, 0);
  });
}

test('native hook contexts wrapping a verified scope support read-only probes and lifecycle repair', async () => {
  const env = renderer(undefined, 'codex-26.1218');
  env.config.mounted = true;
  env.editor.__reactFiber$test.memoizedProps.value = {cache: new Map(), resolve() {}, scope: env.scope};
  assert.equal((await env.probe()).ok, true);
  assertUnchanged(env);
  assert.equal((await env.verify()).ok, true);
  env.nativeSetFlag(false);
  env.flushMicrotasks();
  assert.equal(env.config.flag, true);
  env.runtime.dispose();
  assert.equal(env.watchers.size, 0);
});

test('wrapped providers still require the AppScope chain and complete get/set/watch contract', async () => {
  for (const changed of ['chain', 'get', 'set', 'watch']) {
    const env = renderer();
    env.config.mounted = true;
    const invalid = {...env.scope, [changed]: changed === 'chain' ? new Map() : undefined};
    env.editor.__reactFiber$test.memoizedProps.value = {cache: new Map(), resolve() {}, scope: invalid};
    assert.equal((await env.probe()).ok, false);
    assertUnchanged(env);
  }
});

test('failed lifecycle subscription rolls back the service and gate without enabling the adapter', async () => {
  const env = renderer();
  env.config.mounted = true;
  env.scope.watch = () => { throw Error('scope destroyed during subscription'); };
  assert.equal((await env.probe()).ok, true);
  assertUnchanged(env);
  assert.equal((await env.verify()).ok, false);
  assert.equal(env.config.flag, false);
  assert.equal(env.services.cumberbatch, env.original);
  assert.equal(env.runtime.status().ready, false);
  assert.equal(env.microtasks.length, 0);
});

for (const [name, replace] of [
  ['owner', env => { env.context.__cockpitEnhancements = {...env.state, owner: 'new-owner'}; }],
  ['services container', env => {
    const mapping = env.profile.roles.services;
    env.req.c[mapping.module].exports[mapping.export] = {cumberbatch: {...env.original}};
  }],
]) {
  test(`old disposal does not rewrite the gate after the ${name} has been replaced`, async () => {
    const env = renderer();
    env.config.mounted = true;
    assert.equal((await env.verify()).ok, true);
    const writes = env.config.scopeWrites;
    replace(env);
    env.runtime.dispose();
    assert.equal(env.watchers.size, 0);
    assert.equal(env.config.scopeWrites, writes);
    assert.equal(env.config.flag, true, 'the replacement context owns the gate now');
    assert.equal(env.services.cumberbatch, env.original, 'the old proxy is still removed from its own container');
  });
}

test('disabling an owned runtime still restores its original gate during disposal', async () => {
  const env = renderer();
  env.config.mounted = true;
  assert.equal((await env.verify()).ok, true);
  env.state.nativePredictions = false;
  env.runtime.dispose();
  assert.equal(env.config.flag, false);
  assert.equal(env.services.cumberbatch, env.original);
  assert.equal(env.watchers.size, 0);
});

test('a service container changed after resolution is rejected before mutation', async () => {
  const env = renderer();
  env.config.mounted = true;
  const module = env.req.c[env.profile.roles.services.module];
  let reads = 0;
  Object.defineProperty(module.exports, env.profile.roles.services.export, {
    get() { return ++reads === 1 ? env.services : {cumberbatch: env.original}; },
  });
  assert.equal((await env.verify()).reason, 'prediction-native-service-changed');
  assertUnchanged(env);
});

test('old disposal stops its own API and subscription without disabling a replacement API', async () => {
  const env = renderer();
  env.config.mounted = true;
  assert.equal((await env.verify()).ok, true);
  env.nativeSetFlag(false);
  let foreignWrites = 0;
  env.context.__cockpitNativePredictions = {setReady() { foreignWrites++; throw Error('foreign API'); }};
  env.context.__cockpitLivePredictions.dispose();
  env.flushMicrotasks();
  assert.equal(foreignWrites, 0);
  assert.equal(env.watchers.size, 0);
  assert.equal(env.runtime.status().ready, false);
  assert.equal(env.services.cumberbatch, env.original);
  assert.equal(env.config.flag, false);
});
