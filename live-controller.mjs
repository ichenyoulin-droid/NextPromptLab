import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import predictionContracts from './runtime/cockpit/prediction-contracts.json' with {type: 'json'};

const APP_URL = 'app://-/index.html';
const RUNTIME_FILES = [
  'predictions.js', 'predictions_rspack.js', 'predictions_live.js', 'service_rspack.js',
];
const MAX_DISCOVERY_BYTES = 1024 * 1024;
const MAX_RUNTIME_BYTES = 2 * 1024 * 1024;
const CONTRACT_ROLES = ['gate', 'signal', 'services', 'managerForHost', 'read', 'settings', 'rootScope'];
const STARTUP_RETRYABLE = new Set([
  'discovery-failed', 'discovery-timeout', 'discovery-rejected', 'target-not-found',
  'websocket-open-failed', 'websocket-closed', 'websocket-timeout',
]);

export class LiveControllerError extends Error {
  constructor(code, message = code, details) {
    super(message);
    this.name = 'LiveControllerError';
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

// Renderer/transport errors may include arbitrary messages or response data.
// Publish only the small, stable identifiers needed to locate a failed stage.
export function formatControllerError(error) {
  const payload = {
    state: 'error',
    reason: error instanceof LiveControllerError ? error.code : 'unexpected-error',
    message: error instanceof Error ? error.message : String(error),
  };
  if (error instanceof LiveControllerError && error.details) {
    const details = {};
    for (const name of ['phase', 'lastReason', 'reason', 'method']) {
      const value = error.details[name];
      if (typeof value === 'string' && /^[A-Za-z][A-Za-z0-9_.:-]{0,95}$/.test(value))
        details[name] = value;
    }
    if (Object.keys(details).length) payload.details = details;
  }
  return payload;
}

export function validatePort(value) {
  const text = typeof value === 'number' ? String(value) : value;
  if (typeof text !== 'string' || !/^\d{1,5}$/.test(text))
    throw new LiveControllerError('invalid-port', 'Port must be an integer from 1 to 65535');
  const port = Number(text);
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new LiveControllerError('invalid-port', 'Port must be an integer from 1 to 65535');
  return port;
}

function safeTarget(target, port) {
  if (!target || typeof target !== 'object' || !['page', 'webview'].includes(target.type)
      || target.url !== APP_URL || typeof target.webSocketDebuggerUrl !== 'string') return null;
  const match = target.webSocketDebuggerUrl.match(
    /^ws:\/\/127\.0\.0\.1:(\d{1,5})\/devtools\/(page|webview)\/([^/?#]+)$/,
  );
  if (!match || Number(match[1]) !== port || !match[3]) return null;
  try {
    const parsed = new URL(target.webSocketDebuggerUrl);
    if (parsed.protocol !== 'ws:' || parsed.hostname !== '127.0.0.1'
        || parsed.username || parsed.password || parsed.search || parsed.hash) return null;
  } catch {
    return null;
  }
  return Object.freeze({
    id: typeof target.id === 'string' ? target.id : match[3],
    type: target.type,
    url: target.url,
    webSocketDebuggerUrl: target.webSocketDebuggerUrl,
  });
}

export function selectTarget(payload, portValue) {
  const port = validatePort(portValue);
  if (!Array.isArray(payload))
    throw new LiveControllerError('invalid-target-list', 'CDP target list must be an array');
  const targets = payload.map(target => safeTarget(target, port)).filter(Boolean);
  if (targets.length === 0)
    throw new LiveControllerError('target-not-found', 'No verified Codex application target was found');
  if (targets.length !== 1)
    throw new LiveControllerError('ambiguous-target', 'More than one verified Codex application target was found');
  return targets[0];
}

function listen(target, type, handler) {
  if (typeof target?.addEventListener === 'function') {
    target.addEventListener(type, handler);
    return () => target.removeEventListener?.(type, handler);
  }
  if (typeof target?.on === 'function') {
    target.on(type, handler);
    return () => target.off?.(type, handler) ?? target.removeListener?.(type, handler);
  }
  throw new LiveControllerError('invalid-websocket', 'WebSocket does not support event listeners');
}

function timeoutPromise(ms, code, message) {
  let timer;
  const promise = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new LiveControllerError(code, message)), ms);
  });
  return {promise, cancel: () => clearTimeout(timer)};
}

function startupRemaining(deadline, limit) {
  if (deadline === undefined) return limit;
  const remaining = deadline - Date.now();
  if (remaining <= 0)
    throw new LiveControllerError('startup-timeout', 'Codex predictions did not become ready before the startup deadline');
  return Math.min(limit, remaining);
}

async function within(promise, ms, code, message) {
  const deadline = timeoutPromise(ms, code, message);
  try {
    return await Promise.race([promise, deadline.promise]);
  } finally {
    deadline.cancel();
  }
}

async function discoverTarget({port, fetchImpl, timeoutMs, startupDeadline}) {
  if (typeof fetchImpl !== 'function')
    throw new LiveControllerError('fetch-unavailable', 'A fetch implementation is required');
  const controller = new AbortController();
  const url = `http://127.0.0.1:${port}/json/list`;
  let response;
  try {
    const waitMs = startupRemaining(startupDeadline, timeoutMs);
    response = await within(
      Promise.resolve().then(() => fetchImpl(url, {
        method: 'GET', redirect: 'error', signal: controller.signal,
        headers: {accept: 'application/json'},
      })),
      waitMs, 'discovery-timeout', 'CDP target discovery timed out',
    );
  } catch (error) {
    controller.abort();
    if (error instanceof LiveControllerError) throw error;
    throw new LiveControllerError('discovery-failed', 'CDP target discovery failed');
  }
  if (!response || response.ok !== true)
    throw new LiveControllerError('discovery-rejected', 'CDP target discovery was rejected');
  let text;
  try {
    const waitMs = startupRemaining(startupDeadline, timeoutMs);
    text = await within(Promise.resolve(response.text()), waitMs,
      'discovery-timeout', 'CDP target discovery timed out');
  } finally {
    controller.abort();
  }
  if (typeof text !== 'string' || text.length > MAX_DISCOVERY_BYTES)
    throw new LiveControllerError('invalid-target-list', 'CDP target list is invalid or too large');
  let payload;
  try { payload = JSON.parse(text); }
  catch { throw new LiveControllerError('invalid-target-list', 'CDP target list is not valid JSON'); }
  return selectTarget(payload, port);
}

async function openSocket(url, WebSocketImpl, timeoutMs) {
  if (typeof WebSocketImpl !== 'function')
    throw new LiveControllerError('websocket-unavailable', 'A WebSocket implementation is required');
  let socket;
  try { socket = new WebSocketImpl(url); }
  catch { throw new LiveControllerError('websocket-open-failed', 'Could not create the CDP WebSocket'); }
  const opened = new Promise((resolve, reject) => {
    const removers = [];
    const finish = action => {
      for (const remove of removers) remove();
      action();
    };
    removers.push(listen(socket, 'open', () => finish(() => resolve(socket))));
    removers.push(listen(socket, 'error', () => finish(() => reject(
      new LiveControllerError('websocket-open-failed', 'CDP WebSocket failed to open'),
    ))));
    removers.push(listen(socket, 'close', () => finish(() => reject(
      new LiveControllerError('websocket-closed', 'CDP WebSocket closed before opening'),
    ))));
  });
  try {
    return await within(opened, timeoutMs, 'websocket-timeout', 'CDP WebSocket open timed out');
  } catch (error) {
    try { socket.close(); } catch {}
    throw error;
  }
}

class CdpSession {
  constructor(socket, requestTimeoutMs, onDisconnect, startupDeadline) {
    this.socket = socket;
    this.requestTimeoutMs = requestTimeoutMs;
    this.startupDeadline = startupDeadline;
    this.onDisconnect = onDisconnect;
    this.nextId = 0;
    this.pending = new Map();
    this.listeners = new Set();
    this.closed = false;
    this.removers = [
      listen(socket, 'message', event => { void this.handleMessage(event?.data ?? event); }),
      listen(socket, 'close', () => this.fail(
        new LiveControllerError('cdp-disconnected', 'CDP WebSocket disconnected'),
      )),
      listen(socket, 'error', () => this.fail(
        new LiveControllerError('cdp-websocket-error', 'CDP WebSocket reported an error'),
      )),
    ];
  }

  onEvent(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async handleMessage(data) {
    if (this.closed) return;
    let text;
    try {
      if (typeof data === 'string') text = data;
      else if (typeof data?.text === 'function') text = await data.text();
      else if (data instanceof ArrayBuffer) text = new TextDecoder().decode(data);
      else if (ArrayBuffer.isView(data)) text = new TextDecoder().decode(data);
      else throw new Error('unsupported frame');
      const message = JSON.parse(text);
      if (!message || typeof message !== 'object') throw new Error('invalid message');
      if (Number.isInteger(message.id)) {
        const pending = this.pending.get(message.id);
        if (!pending) return;
        this.pending.delete(message.id);
        clearTimeout(pending.timer);
        if (message.error) {
          pending.reject(new LiveControllerError('cdp-command-error',
            `CDP command ${pending.method} failed`, {
              method: pending.method,
              code: message.error.code,
              message: message.error.message,
            }));
        } else pending.resolve(message.result ?? {});
        return;
      }
      if (typeof message.method === 'string') {
        for (const listener of this.listeners) listener(message);
      }
    } catch {
      this.fail(new LiveControllerError('cdp-protocol-error', 'CDP returned an invalid message'));
    }
  }

  request(method, params = {}) {
    if (this.closed) return Promise.reject(
      new LiveControllerError('cdp-disconnected', 'CDP WebSocket is closed'),
    );
    // During launch, asynchronous renderer work shares the launch deadline.
    // The normal per-command timeout resumes once the controller is ready.
    const timeoutMs = startupRemaining(this.startupDeadline,
      this.startupDeadline === undefined ? this.requestTimeoutMs : Infinity);
    const timeoutCode = this.startupDeadline === undefined ? 'cdp-command-timeout' : 'startup-timeout';
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new LiveControllerError(timeoutCode, `CDP command ${method} timed out`, {method}));
      }, timeoutMs);
      this.pending.set(id, {resolve, reject, timer, method});
      try { this.socket.send(JSON.stringify({id, method, params})); }
      catch {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new LiveControllerError('cdp-send-failed', `Could not send CDP command ${method}`, {method}));
      }
    });
  }

  fail(error) {
    if (this.closed) return;
    this.closed = true;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
    this.onDisconnect?.(error);
    try { this.socket.close(); } catch {}
  }

  close() {
    if (!this.closed) this.fail(new LiveControllerError('controller-disposed', 'Live controller disposed'));
    for (const remove of this.removers.splice(0)) remove();
    try { this.socket.close(); } catch {}
  }
}

function evaluatedValue(reply, method = 'Runtime.evaluate') {
  if (reply?.exceptionDetails)
    throw new LiveControllerError('runtime-exception', `${method} raised an exception`, {
      text: reply.exceptionDetails.text,
    });
  const remote = reply?.result;
  if (!remote || typeof remote !== 'object')
    throw new LiveControllerError('runtime-result-invalid', `${method} returned no value`);
  if (!Object.hasOwn(remote, 'value'))
    throw new LiveControllerError('runtime-result-invalid', `${method} returned a non-serializable value`);
  return remote.value;
}

async function evaluate(session, contextId, expression) {
  const reply = await session.request('Runtime.evaluate', {
    expression, contextId, awaitPromise: true, returnByValue: true,
    userGesture: false, replMode: false,
  });
  return evaluatedValue(reply);
}

export function validatePredictionContracts(value) {
  const invalid = () => { throw new LiveControllerError('prediction-contracts-invalid', 'Prediction contract data is invalid'); };
  const exactKeys = (object, keys) => object !== null && typeof object === 'object'
    && !Array.isArray(object) && Object.keys(object).length === keys.length
    && keys.every(key => Object.hasOwn(object, key));
  const identifier = value => typeof value === 'string' && /^[A-Za-z0-9_$]{1,64}$/.test(value);
  if (!exactKeys(value, ['schemaVersion', 'runtime', 'profiles']) || value.schemaVersion !== 1
    || !exactKeys(value.runtime, ['moduleId']) || value.runtime.moduleId !== '348410'
    || !Array.isArray(value.profiles) || value.profiles.length < 1 || value.profiles.length > 8) invalid();
  const ids = new Set();
  for (const profile of value.profiles) {
    if (!exactKeys(profile, ['id', 'roles', 'anchors', 'startup'])
      || typeof profile.id !== 'string' || !/^codex-[A-Za-z0-9_.-]{1,64}$/.test(profile.id)
      || ids.has(profile.id) || !exactKeys(profile.roles, CONTRACT_ROLES)
      || !exactKeys(profile.anchors, ['signal', 'settings'])) invalid();
    ids.add(profile.id);
    const modules = new Set();
    for (const role of CONTRACT_ROLES) {
      const mapping = profile.roles[role];
      if (!exactKeys(mapping, ['module', 'export']) || !identifier(mapping.module)
        || !identifier(mapping.export) || modules.has(mapping.module)) invalid();
      modules.add(mapping.module);
    }
    for (const [role, required] of [['signal', ['"4290031608"', 'appServices.cumberbatch']],
      ['settings', ['composer-predictions-enabled']]]) {
      const anchors = profile.anchors[role];
      if (!Array.isArray(anchors) || anchors.length > 8
        || anchors.some(anchor => typeof anchor !== 'string' || !anchor.length || anchor.length > 128)
        || required.some(anchor => !anchors.includes(anchor))) invalid();
    }
    if (profile.startup !== null && (!exactKeys(profile.startup, ['rootModule', 'entryModule', 'applicationModule'])
      || !Object.values(profile.startup).every(identifier))) invalid();
  }
  return value;
}

function buildBootstrap(owner, sources) {
  const ownerValue = JSON.stringify(owner);
  const contractsValue = JSON.stringify(predictionContracts);
  const runtimeSource = sources.join('\n');
  return `;(() => {
    const root = window;
    const owner = ${ownerValue};
    const slot = '__nextPromptLabLiveController';
    const priorController = root[slot];
    const previous = root.__cockpitEnhancements;
    if (priorController?.owner && priorController.owner !== owner)
      return {ok:false,reason:'controller-conflict'};
    if (previous?.owner && previous.owner !== owner && previous.nativePredictions === true)
      return {ok:false,reason:'prediction-owner-conflict'};
    const priorLive = root.__cockpitLivePredictions;
    if (priorLive && priorLive.version !== 'nextpromptlab-live-v4') {
      let status;
      try { status = root.__cockpitNativePredictions?.runtime?.status?.(); } catch {}
      // Reject before claiming ownership: failure cleanup must not dispose an
      // active or unrecognized runtime left by another extension/controller.
      if (status?.ready !== false || status?.inFlight !== 0 || typeof priorLive.dispose !== 'function')
        return {ok:false,reason:'runtime-version-conflict'};
    }
    root[slot] = {owner, previousEnhancements: previous};
    const freeze = value => {
      if (value && typeof value === 'object') {
        Object.values(value).forEach(freeze);
        Object.freeze(value);
      }
      return value;
    };
    root.__cockpitEnhancements = {
      ...previous,
      owner,
      predictionContracts: freeze(${contractsValue}),
      nativeFast: false,
      nativePredictions: true,
      quotaCompat: false,
      apiKeyAuthVerified: true,
      apiService: false,
      managedApiQuota: false,
      nativePatchState: 'pending',
      nativePatchMode: 'prediction-only',
      nativePatchReason: undefined,
      nativePredictionPatchState: 'pending',
      nativePredictionPatchReason: undefined,
    };
    ${runtimeSource}
    if (root.__cockpitLivePredictions?.version !== 'nextpromptlab-live-v4')
      return {ok:false,reason:'runtime-version-conflict'};
    const ready = typeof root.__cockpitNativePredictions?.runtime?.dispose === 'function'
      && typeof root.__cockpitPredictionRspack?.transform === 'function'
      && typeof root.__cockpitLivePredictions?.install === 'function'
      && typeof root.__cockpitLivePredictions?.probe === 'function'
      && typeof root.__cockpitServiceRspack?.verifyRequestedDocument === 'function';
    return ready ? {ok:true,reason:'runtime-bootstrapped'}
      : {ok:false,reason:'runtime-bootstrap-incomplete'};
  })()
  //# sourceURL=nextpromptlab-live-bootstrap.js`;
}

function installExpression() {
  return `;(async () => {
    // A discovered app target can precede script parsing and module execution.
    // Once complete, a missing/unknown entry is a genuine contract failure.
    if (window.document?.readyState !== 'complete')
      return {ok:false,reason:'prediction-document-pending'};
    const runtime = window.__cockpitServiceRspack;
    const live = window.__cockpitLivePredictions;
    if (typeof runtime?.verifyRequestedDocument !== 'function' || typeof live?.probe !== 'function')
      return {ok:false,reason:'prediction-runtime-unavailable'};
    const probe = await live.probe(Array.from(window.document.scripts ?? [], script => script.src));
    if (probe?.ok !== true) return probe;
    if (probe.contract !== 'codex-live-v4' || typeof probe.profile !== 'string')
      return {ok:false,reason:'prediction-probe-contract'};
    const result = await runtime.verifyRequestedDocument();
    const profile = result?.profile ?? live.status?.().profile;
    if (result?.ok === true && profile !== probe.profile)
      return {ok:false,reason:'prediction-contract-changed'};
    return {...result, compatibility:{state:'verified',contract:probe.contract,profile:probe.profile}};
  })()
  //# sourceURL=nextpromptlab-live-install.js`;
}

function disposeExpression(owner) {
  const ownerValue = JSON.stringify(owner);
  return `;(() => {
    const root = window, slot = '__nextPromptLabLiveController';
    const state = root[slot];
    if (state?.owner === ${ownerValue}) {
      try { root.__cockpitNativePredictions?.runtime?.dispose?.(); } catch {}
      if (root.__cockpitEnhancements?.owner === ${ownerValue})
        root.__cockpitEnhancements = state.previousEnhancements;
      delete root[slot];
    }
    return {ok:true,reason:'disposed'};
  })()`;
}

async function loadRuntime(readFileImpl) {
  validatePredictionContracts(predictionContracts);
  const values = await Promise.all(RUNTIME_FILES.map(async name => {
    const value = await readFileImpl(new URL(`./runtime/cockpit/${name}`, import.meta.url), 'utf8');
    if (typeof value !== 'string' || value.length === 0 || value.length > MAX_RUNTIME_BYTES)
      throw new LiveControllerError('runtime-source-invalid', `Runtime source ${name} is invalid`);
    return value;
  }));
  return values;
}

function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }

class LiveController {
  constructor({port, target, session, contextId, owner, attempts, result}) {
    this.port = port;
    this.target = target;
    this.session = session;
    this.contextId = contextId;
    this.owner = owner;
    this.disposeTask = null;
    this.closedResult = null;
    this.closedTask = new Promise(resolve => { this.resolveClosed = resolve; });
    this.snapshot = {
      state: 'ready', reason: result.reason ?? 'native-predictions-live', port,
      target: {id: target.id, type: target.type, url: target.url},
      contextId, attempts,
      compatibility: result.compatibility,
    };
  }

  status() { return structuredClone(this.snapshot); }

  whenClosed() { return this.closedTask; }

  finishClosed() {
    if (this.closedResult) return;
    this.closedResult = this.status();
    this.resolveClosed(this.closedResult);
  }

  disconnected(error) {
    if (!['disposing', 'disposed'].includes(this.snapshot.state)) {
      this.snapshot.state = 'disconnected';
      this.snapshot.reason = error.code ?? 'cdp-disconnected';
      this.finishClosed();
    }
  }

  async dispose() {
    if (this.disposeTask) return this.disposeTask;
    this.disposeTask = (async () => {
      this.snapshot.state = 'disposing';
      this.snapshot.reason = 'dispose-requested';
      try {
        if (!this.session.closed)
          await evaluate(this.session, this.contextId, disposeExpression(this.owner));
      } catch {
        // The local socket still closes even if the renderer has already gone.
      } finally {
        this.session.close();
        this.snapshot.state = 'disposed';
        this.snapshot.reason = 'disposed';
        this.finishClosed();
      }
    })();
    return this.disposeTask;
  }
}

export async function attachLiveControllerWhenReady(options = {}) {
  const startupTimeoutMs = options.startupTimeoutMs ?? 60000;
  const startupRetryDelayMs = options.startupRetryDelayMs ?? 250;
  for (const [name, value, min, max] of [
    ['startupTimeoutMs', startupTimeoutMs, 1, 120000],
    ['startupRetryDelayMs', startupRetryDelayMs, 1, 5000],
  ]) {
    if (!Number.isInteger(value) || value < min || value > max)
      throw new LiveControllerError('invalid-option', `${name} is outside its supported range`);
  }
  const deadline = Date.now() + startupTimeoutMs;
  let lastError;
  do {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    try {
      return await attachLiveControllerInternal({
        ...options,
        discoveryTimeoutMs: Math.min(options.discoveryTimeoutMs ?? 1000, remaining),
      }, deadline);
    } catch (error) {
      if (error instanceof LiveControllerError && error.code === 'startup-timeout') {
        error.details = {phase: 'preparation', lastReason: lastError?.code, ...error.details};
        throw error;
      }
      if (Date.now() >= deadline) { lastError = error; break; }
      if (!(error instanceof LiveControllerError) || !STARTUP_RETRYABLE.has(error.code)) throw error;
      lastError = error;
    }
    const delay = Math.min(startupRetryDelayMs, deadline - Date.now());
    if (delay > 0) await sleep(delay);
  } while (Date.now() < deadline);
  throw new LiveControllerError('startup-timeout',
    'Codex predictions did not become ready before the startup deadline', {
      phase: 'discovery', lastReason: lastError?.code,
    });
}

export async function attachLiveController(options = {}) {
  return attachLiveControllerInternal(options);
}

async function attachLiveControllerInternal(options, startupDeadline) {
  const port = validatePort(options.port);
  const discoveryTimeoutMs = options.discoveryTimeoutMs ?? 4000;
  const requestTimeoutMs = options.requestTimeoutMs ?? 4000;
  const installAttempts = options.installAttempts ?? 40;
  const retryDelayMs = options.retryDelayMs ?? 250;
  for (const [name, value, min, max] of [
    ['discoveryTimeoutMs', discoveryTimeoutMs, 1, 60000],
    ['requestTimeoutMs', requestTimeoutMs, 1, 60000],
    ['installAttempts', installAttempts, 1, 100],
    ['retryDelayMs', retryDelayMs, 0, 5000],
  ]) {
    if (!Number.isInteger(value) || value < min || value > max)
      throw new LiveControllerError('invalid-option', `${name} is outside its supported range`);
  }
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const WebSocketImpl = options.WebSocketImpl ?? globalThis.WebSocket;
  const readFileImpl = options.readFileImpl ?? readFile;
  const preparation = Promise.all([
    discoverTarget({port, fetchImpl, timeoutMs: discoveryTimeoutMs, startupDeadline}),
    loadRuntime(readFileImpl),
  ]);
  // Initial fetch setup can consume a very small launch budget synchronously.
  // Observe background preparation even if the remaining-budget check throws.
  preparation.catch(() => {});
  const [target, sources] = startupDeadline === undefined ? await preparation
    : await within(preparation, startupRemaining(startupDeadline, Infinity), 'startup-timeout',
      'Codex startup preparation did not finish before the startup deadline');
  const socket = await openSocket(target.webSocketDebuggerUrl, WebSocketImpl,
    startupRemaining(startupDeadline, discoveryTimeoutMs));
  let controller;
  const session = new CdpSession(socket, requestTimeoutMs, error => controller?.disconnected(error), startupDeadline);
  const contexts = new Map();
  let frameId;
  const contextWaiters = new Set();
  const chooseContext = () => [...contexts.entries()]
    .find(([, value]) => value.isDefault === true && value.frameId === frameId)?.[0];
  const notifyContext = () => {
    const id = chooseContext();
    if (!Number.isInteger(id)) return;
    for (const resolve of contextWaiters) resolve(id);
    contextWaiters.clear();
  };
  const removeEvents = session.onEvent(message => {
    if (message.method === 'Runtime.executionContextCreated') {
      const context = message.params?.context;
      if (Number.isInteger(context?.id)) {
        contexts.set(context.id, {
          isDefault: context.auxData?.isDefault === true,
          frameId: context.auxData?.frameId,
        });
        notifyContext();
      }
    } else if (message.method === 'Runtime.executionContextDestroyed') {
      contexts.delete(message.params?.executionContextId);
    } else if (message.method === 'Runtime.executionContextsCleared') contexts.clear();
  });
  const waitForContext = async () => {
    const existing = chooseContext();
    if (Number.isInteger(existing)) return existing;
    return within(new Promise(resolve => contextWaiters.add(resolve)),
      startupRemaining(startupDeadline, startupDeadline === undefined ? requestTimeoutMs : Infinity),
      startupDeadline === undefined ? 'context-timeout' : 'startup-timeout',
      'Main renderer execution context was not observed');
  };
  let contextId;
  let bootstrapAttempted = false;
  let phase = 'renderer';
  let lastReason;
  const owner = `nextpromptlab-${randomUUID()}`;
  try {
    await session.request('Page.enable');
    const tree = await session.request('Page.getFrameTree');
    frameId = tree?.frameTree?.frame?.id;
    if (typeof frameId !== 'string' || frameId.length === 0)
      throw new LiveControllerError('main-frame-missing', 'CDP did not return a main frame');
    notifyContext();
    phase = 'context';
    await session.request('Runtime.enable');
    contextId = await waitForContext();
    // The renderer may install our owner before its CDP response is received.
    phase = 'bootstrap';
    bootstrapAttempted = true;
    const bootstrap = await evaluate(session, contextId, buildBootstrap(owner, sources));
    if (bootstrap?.ok !== true)
      throw new LiveControllerError('runtime-bootstrap-failed',
        'Cockpit prediction runtime could not be bootstrapped', {reason: bootstrap?.reason});
    let result;
    let attempts = 0;
    phase = 'install';
    while (startupDeadline !== undefined || attempts < installAttempts) {
      attempts++;
      result = await evaluate(session, contextId, installExpression());
      lastReason = result?.reason;
      if (result?.ok === true) {
        if (result.compatibility?.state !== 'verified' || result.compatibility.contract !== 'codex-live-v4'
          || !predictionContracts.profiles.some(profile => profile.id === result.compatibility.profile))
          throw new LiveControllerError('prediction-compatibility-failed',
            'The native contract probe did not return verified compatibility', {reason:'prediction-probe-contract'});
        startupRemaining(startupDeadline, 0);
        session.startupDeadline = undefined;
        controller = new LiveController({port, target, session, contextId, owner, attempts, result});
        return controller;
      }
      if (!['prediction-editor-pending', 'prediction-document-pending'].includes(result?.reason))
        throw new LiveControllerError('prediction-install-failed',
          'Cockpit live prediction adapter was not installed', {reason: result?.reason});
      if (startupDeadline !== undefined || attempts < installAttempts)
        await sleep(startupRemaining(startupDeadline, retryDelayMs));
    }
    throw new LiveControllerError('prediction-editor-timeout',
      'The native prediction editor did not become ready in time');
  } catch (error) {
    if (error instanceof LiveControllerError) {
      error.details = {phase, ...(lastReason ? {lastReason} : {}), ...error.details};
    }
    if (bootstrapAttempted && Number.isInteger(contextId) && !session.closed) {
      // Dispatch cleanup even at the deadline, but do not start a fresh timeout
      // budget. CDP sends are ordered; closing keeps already queued messages.
      const cleanupBudget = startupDeadline === undefined ? requestTimeoutMs : Math.max(0, startupDeadline - Date.now());
      session.startupDeadline = undefined;
      try {
        const cleanup = evaluate(session, contextId, disposeExpression(owner));
        cleanup.catch(() => {});
        if (cleanupBudget > 0) await within(cleanup, cleanupBudget, 'cleanup-timeout', 'Startup cleanup timed out');
      } catch {}
    }
    session.close();
    throw error;
  } finally {
    contextWaiters.clear();
    removeEvents();
  }
}

