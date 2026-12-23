// Codex can finish loading before the browser worker has a profile. Reuse
// the mounted editor and local manager, never reload an existing conversation.
(() => {
  const root = window;
  const VERSION = "nextpromptlab-live-v4";
  const previousRuntime = root.__cockpitLivePredictions;
  if (previousRuntime?.version === VERSION) return;
  if (previousRuntime) {
    // A failed attach leaves its loaded module in the document. Replace only
    // an inactive module; the controller checks ownership before evaluating us.
    const status = root.__cockpitNativePredictions?.runtime?.status?.();
    if (status?.ready !== false || status.inFlight !== 0
      || typeof previousRuntime.dispose !== "function") return;
    try { previousRuntime.dispose(); } catch { return; }
  }
  const flag = "4290031608";
  let release;
  let activeProfile;
  const roles = ["gate", "signal", "services", "managerForHost", "read", "settings", "rootScope"];
  const pending = { ok: false, reason: "prediction-editor-pending" };
  const unsupported = { ok: false, reason: "prediction-live-unsupported" };

  function editorScope(editor, rootId) {
    // Only accept the scope provider on this editor's ancestor chain.
    for (let el = editor; el; el = el.parentElement) {
      const key = Object.keys(el).find(name => name.startsWith("__reactFiber$"));
      if (!key) continue;
      let fiber = el[key];
      for (let depth = 0; fiber && depth < 400; depth++, fiber = fiber.return) {
        if (fiber.tag !== 10) continue;
        const value = fiber.memoizedProps?.value;
        // Native providers expose either the scope itself or their hook
        // context { cache, resolve, scope }. Validate the same scope contract.
        for (const scope of [value, value?.scope]) {
          if (scope?.chain instanceof Map && scope.chain.has(rootId)
            && typeof scope.get === "function" && typeof scope.set === "function"
            && typeof scope.watch === "function") return scope;
        }
      }
      break;
    }
  }

  // Supported builds split the bootstrap into multiple scripts. Resolve just the runtime
  // by module id; its content hash is specific to each desktop build.
  function runtimeEntry(entries) {
    if (!Array.isArray(entries)) return null;
    const matches = entries.filter(url => /^app:\/\/-\/assets\/348410\.[a-f0-9]+\.js$/.test(url));
    return matches.length === 1 ? matches[0] : null;
  }

  function visibleEditor(editor) {
    if (!editor.isConnected || ![...editor.getClientRects()].some(rect => rect.width > 0 && rect.height > 0))
      return false;
    const style = root.getComputedStyle(editor);
    return style.display !== "none" && !["hidden", "collapse"].includes(style.visibility);
  }

  function selectProfile(req, contracts) {
    if (contracts?.schemaVersion !== 1 || contracts.runtime?.moduleId !== "348410"
      || !Array.isArray(contracts.profiles) || !contracts.profiles.length || contracts.profiles.length > 8)
      return unsupported;
    const ids = new Set();
    const matches = [];
    for (const profile of contracts.profiles) {
      if (typeof profile?.id !== "string" || !/^codex-[A-Za-z0-9_.-]{1,64}$/.test(profile.id)
        || ids.has(profile.id) || Object.keys(profile.roles ?? {}).length !== roles.length)
        return unsupported;
      ids.add(profile.id);
      const values = {}, modules = new Set();
      let complete = true;
      for (const role of roles) {
        const mapping = profile.roles[role];
        if (!mapping || !/^[A-Za-z0-9_$]{1,64}$/.test(mapping.module)
          || !/^[A-Za-z0-9_$]{1,64}$/.test(mapping.export) || modules.has(mapping.module)) return unsupported;
        modules.add(mapping.module);
        // Never initialize a module to discover its exports. Only a complete
        // profile already executed by the application is eligible.
        const cached = Object.getOwnPropertyDescriptor(req.c, mapping.module)?.value?.exports;
        if (!Object.prototype.hasOwnProperty.call(req.m, mapping.module)
          || !cached || !Object.prototype.hasOwnProperty.call(cached, mapping.export)) complete = false;
        else values[role] = cached[mapping.export];
      }
      for (const [role, required] of [["signal", ['"' + flag + '"', "appServices.cumberbatch"]],
        ["settings", ["composer-predictions-enabled"]]]) {
        const anchors = profile.anchors?.[role];
        if (!Array.isArray(anchors) || anchors.length > 8
          || anchors.some(value => typeof value !== "string" || !value.length || value.length > 128)
          || required.some(value => !anchors.includes(value))) return unsupported;
        const factory = String(req.m[profile.roles[role].module]);
        if (!anchors.every(value => factory.includes(value))) complete = false;
      }
      if (complete) {
        const serviceRole = profile.roles.services;
        matches.push({ ...values, profile: profile.id,
          currentServices: () => req.c[serviceRole.module]?.exports?.[serviceRole.export] });
      }
    }
    if (matches.length > 1) return { ok: false, reason: "prediction-contract-ambiguous" };
    return matches[0] ?? unsupported;
  }

  async function resolve(url, contracts) {
    if (document.readyState !== "complete") return pending;
    const editors = [...document.querySelectorAll('.ProseMirror[contenteditable="true"]')].filter(visibleEditor);
    if (!editors.length) return pending;
    // Like the speed menu, only import entry modules already used by this page.
    const req = (await import(url)).__webpack_require__;
    if (!req?.c || !req.m || String(req.j) !== "348410") return unsupported;
    const selectedProfile = selectProfile(req, contracts);
    if (selectedProfile.ok === false) return selectedProfile;
    const { gate, signal, services, managerForHost, read, settings, rootScope, profile, currentServices } = selectedProfile;
    if (rootScope?.id === undefined) return unsupported;
    const candidates = editors.filter(visibleEditor)
      .map(editor => ({ editor, scope: editorScope(editor, rootScope.id) }))
      .filter(candidate => candidate.scope);
    const focused = candidates.filter(({ editor }) => editor === document.activeElement || editor.contains(document.activeElement));
    const selected = focused.length === 1 ? focused : candidates;
    if (!selected.length || !signal || !services?.cumberbatch) return pending;
    if (selected.length !== 1) return { ok: false, reason: "prediction-editor-ambiguous" };
    const { editor, scope } = selected[0];
    if (typeof gate?.resolve !== "function" || typeof managerForHost !== "function"
      || typeof read !== "function" || typeof settings !== "function"
      || !Object.getOwnPropertyDescriptor(services, "cumberbatch")?.writable) return unsupported;
    // Authentication selects the request route in predictions.js. It does not
    // determine editor readiness: custom providers can legitimately return null.
    if (!visibleEditor(editor)) return pending;
    const readPreference = s => read(s.get.bind(s), settings().enabled);
    const nativeEnabled = s => readPreference(s) === true;
    return { scope, services, gate, signal, managerForHost, nativeEnabled, readPreference, editor, profile, currentServices };
  }

  function eligible(state) {
    return root.__cockpitEnhancements === state && state?.nativePredictions === true
      && state.apiKeyAuthVerified === true && !state.apiService && root.top === root
      && location.protocol === "app:" && location.hostname === "-" && location.pathname === "/index.html";
  }

  function inspect(result) {
    const { scope, services, gate, signal, readPreference } = result;
    const descriptor = Object.getOwnPropertyDescriptor(services, "cumberbatch");
    const original = descriptor?.value;
    if (!descriptor?.writable || typeof original?.isEnabledByRemoteConfig !== "function"
      || typeof original?.requestUserMessagePrediction !== "function")
      return { ok: false, reason: "prediction-native-service-contract" };
    const previous = scope.get(gate, flag), preference = readPreference(scope), enabled = scope.get(signal);
    if (typeof previous !== "boolean" || typeof preference !== "boolean" || typeof enabled !== "boolean")
      return { ok: false, reason: "prediction-native-signal-contract" };
    return { ok: true, original, previous };
  }

  // This probe reads only the already mounted editor's contracts. It never
  // requests a prediction, registers a manager or changes native services/flags.
  async function probe(entries) {
    const state = root.__cockpitEnhancements, url = runtimeEntry(entries);
    const contracts = state?.predictionContracts;
    if (!eligible(state) || !url)
      return { ok: false, reason: "prediction-runtime-entry-unsupported" };
    try {
      const result = await resolve(url, contracts);
      if (result.ok === false) return result;
      if (!eligible(state) || state.predictionContracts !== contracts)
        return { ok: false, reason: "prediction-owner-changed" };
      const contract = inspect(result);
      if (!contract.ok) return contract;
      return { ok: true, reason: "prediction-contract-verified", contract: "codex-live-v4", profile: result.profile };
    } catch {
      return { ok: false, reason: "prediction-probe-error" };
    }
  }

  async function install(entries) {
    const state = root.__cockpitEnhancements, api = root.__cockpitNativePredictions;
    const contracts = state?.predictionContracts;
    const url = runtimeEntry(entries);
    if (!eligible(state) || !api || !url) return unsupported;
    if (release) return { ok: api.runtime.allow("local"), live: true, profile: activeProfile };
    try {
      const result = await resolve(url, contracts);
      if (result.ok === false) return result;
      if (!eligible(state) || state.predictionContracts !== contracts)
        return { ok: false, reason: "prediction-owner-changed" };
      if (release || state.nativePredictionPatchState === "active") return pending;
      const { scope, services, gate, signal, managerForHost, nativeEnabled, currentServices } = result;
      // Re-read the contract at the mutation boundary; a previous successful
      // probe is never permission to install into a changed editor/service.
      if (currentServices() !== services) return { ok: false, reason: "prediction-native-service-changed" };
      const contract = inspect(result);
      if (!contract.ok) return contract;
      const { original, previous } = contract;
      api.runtime.register({ managerForHost, nativeEnabled, sampleViaManager: true });
      const adapter = api.runtime.serviceFor(scope, "local", original);
      const proxy = new Proxy(original, {
        get(target, key) {
          if (key === "isEnabledByRemoteConfig" || key === "requestUserMessagePrediction") return adapter[key];
          return Reflect.get(target, key, target);
        },
      });
      const owner = state.owner, controllerOwner = root.__nextPromptLabLiveController?.owner;
      let stopped = false, queued = false, stopWatching;
      const ownsInstallation = () => root.__cockpitEnhancements === state && state.owner === owner
        && state.predictionContracts === contracts
        && root.__nextPromptLabLiveController?.owner === controllerOwner
        && root.__cockpitNativePredictions === api
        && currentServices() === services && services.cumberbatch === proxy;
      const restore = () => {
        // Invalidate pending microtasks before unsubscribing or restoring the
        // flag: either operation can synchronously notify the native graph.
        stopped = true;
        queued = false;
        try { stopWatching?.(); } catch { /* scope already destroyed */ }
        stopWatching = undefined;
        try { api.setReady(false); } catch { /* this installation's API was retired */ }
        if (services.cumberbatch !== proxy) return;
        let restoreFlag = false;
        try { restoreFlag = ownsInstallation(); } catch { /* services retired */ }
        services.cumberbatch = original;
        if (restoreFlag && !previous && scope.get(gate, flag) === true) scope.set(gate, flag, false);
      };
      release = restore;
      const ownsActiveService = () => !stopped && release === restore && eligible(state)
        && api.runtime.allow("local") && ownsInstallation();
      services.cumberbatch = proxy;
      if (!api.setReady(true)) throw Error("prediction-not-ready");
      // The native signal still reads the user's composer preference. Only
      // change the in-memory prediction flag, never persisted preferences.
      if (!previous) scope.set(gate, flag, true);
      if (scope.get(signal) !== nativeEnabled(scope)) throw Error("prediction-signal-mismatch");
      // Native gate refreshes can overwrite the in-memory flag after attach.
      // Tipu.watch supplies a tracked scope and returns its unsubscribe function;
      // read inside the effect, but defer writes until outside that graph turn.
      stopWatching = scope.watch(readScope => {
        try {
          if (readScope.get(gate, flag) !== false || queued || !ownsActiveService()) return;
          queued = true;
          root.queueMicrotask(() => {
            queued = false;
            try {
              if (ownsActiveService() && scope.get(gate, flag) === false) scope.set(gate, flag, true);
            } catch { /* owner, service or scope was retired */ }
          });
        } catch { /* the tracked scope is no longer available */ }
      });
      if (typeof stopWatching !== "function") throw Error("prediction-watch-contract");
      const reason = "native-predictions-live";
      state.nativePredictionPatchState = "active";
      state.nativePredictionPatchReason = reason;
      activeProfile = result.profile;
      root.addEventListener("pagehide", dispose, { once: true });
      return { ok: true, live: true, reason, profile: activeProfile };
    } catch {
      if (release) api.runtime.dispose();
      return unsupported;
    }
  }

  function dispose() {
    const restore = release;
    release = undefined;
    activeProfile = undefined;
    root.removeEventListener("pagehide", dispose);
    try { restore?.(); } catch { /* scope already destroyed */ }
  }
  root.__cockpitLivePredictions = { version: VERSION, probe, install, dispose, runtimeEntry,
    status: () => ({ profile: activeProfile }) };
})();
