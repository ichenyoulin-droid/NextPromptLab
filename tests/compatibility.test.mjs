import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, writeFile, rm, readFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ADAPTER, analyzeCompatibility, inspectSources, validVersion } from '../compatibility.mjs';
import { asarBuffer, fixtureFiles, createFixture, newFixtureFiles, newPaths } from './create-compatibility-fixture.mjs';

const runtimePath = 'webview/assets/348410.abcdef0123.js';
const cli = fileURLToPath(new URL('../bin/check-compatibility.mjs', import.meta.url));
const directory = process.platform === 'win32' ? 'D:/temp' : os.tmpdir();

async function fixture(run) {
  await mkdir(directory, { recursive: true });
  const resources = await mkdtemp(path.join(directory, 'NPL-compat-'));
  try { await createFixture(resources); await run(resources); }
  finally { await rm(resources, { recursive: true, force: true }); }
}

function inspect(files = fixtureFiles()) {
  return inspectSources(files.get('webview/index.html'), new Map([...files].filter(([name]) => name.endsWith('.js')).map(([name, source]) => [name.slice(8), source])));
}

function changeRuntime(edit) {
  const files = fixtureFiles();
  files.set(runtimePath, edit(files.get(runtimePath)));
  return files;
}

test('a new numeric version is a candidate only when all referenced module contracts match', async () => {
  await fixture(async resources => {
    for (const version of ['26.1215.9514.0', '26.9999.7.0', '1.0.0.0']) {
      const result = await analyzeCompatibility({ resources, version });
      assert.equal(result.state, 'candidate'); assert.equal(result.compatible, true);
      assert.equal(result.reason, 'static-contracts-match-live-check-required');
      assert.equal(result.version, version); assert.equal(result.adapter, ADAPTER);
      assert.equal(result.staticProfile, 'codex-26.1215');
      assert.match(result.fingerprint, /^[a-f0-9]{64}$/);
    }
  });
});

test('file changes are re-read even when the version stays unchanged', async () => {
  await fixture(async resources => {
    const first = await analyzeCompatibility({ resources, version: '26.1215.9514.0' });
    await createFixture(resources, { incompatible: true });
    const second = await analyzeCompatibility({ resources, version: '26.1215.9514.0' });
    assert.equal(second.compatible, false); assert.equal(second.reason, 'adapter-modules-missing');
    assert.notEqual(first.fingerprint, second.fingerprint);
  });
});

test('factory text in strings or comments cannot supply a missing module', () => {
  const original = fixtureFiles().get(runtimePath);
  const factory = original.match(/dlg1\(e,t,n\)\{.*?let value=\{\};\}/)[0];
  for (const decoy of [JSON.stringify(factory), `/* ${factory} */`, '`'+factory+'`']) {
    const files = changeRuntime(source => source.replace('dlg1(e,t,n)', 'other(e,t,n)') + ';' + decoy);
    assert.throws(() => inspect(files), /adapter-modules-missing/);
  }
});

test('module exports and prediction anchors must belong to their expected factory', () => {
  assert.throws(() => inspect(changeRuntime(source => source.replace('S:function', 'other:function'))), /adapter-export-mismatch/);
  assert.throws(() => inspect(changeRuntime(source => source.replace('let flag="4290031608";', '').replace('let preference=', 'let decoy="4290031608";let preference='))), /prediction-signal-contract-mismatch/);
  assert.throws(() => inspect(changeRuntime(source => source.replace('n.appServices.cumberbatch', 'n.otherService') + ';"appServices.cumberbatch"')), /prediction-signal-contract-mismatch/);
  assert.throws(() => inspect(changeRuntime(source => source.replace('"composer-predictions-enabled"', '"other-preference"') + ';"composer-predictions-enabled"')), /prediction-preference-contract-mismatch/);
});

test('unrelated nested template expressions cannot affect required factory discovery', () => {
  const extra = 'var unrelated=`prefix ${(() => { const object={inner:`nested ${"}"}`}; return /[{}]/.test(object.inner); })()} suffix`;';
  assert.equal(inspect(changeRuntime(source => extra + source)).moduleIds.length, 7);
  const fake = '`prefix ${"literal"} dlg1(e,t,n){n.d(t,{S:()=>true});} suffix`;';
  assert.throws(() => inspect(changeRuntime(source => source.replace('dlg1(e,t,n)', 'other(e,t,n)') + fake)), /adapter-modules-missing/);
  assert.throws(() => inspect(changeRuntime(source => source.replace('let flag="4290031608";', 'let flag=`4290031608`;'))), /factory-syntax-unsupported/);
});

test('duplicate factories and runtime entries are rejected', () => {
  assert.throws(() => inspect(changeRuntime(source => source.replace('var modules={', 'var modules={OMIV(e,t,n){n.d(t,{J:()=>true});},'))), /adapter-modules-ambiguous/);
  const files = fixtureFiles();
  files.set('webview/index.html', files.get('webview/index.html') + '<script src="/assets/348410.abcdef0123.js"></script>');
  assert.throws(() => inspect(files), /script-source-duplicate/);
});

test('runtime export comments and strings do not authorize a runtime', () => {
  for (const substitute of ['/* export{req as __webpack_require__}; */', '"export{req as __webpack_require__};"']) {
    assert.throws(() => inspect(changeRuntime(source => source.replace('export{req as __webpack_require__};', substitute))), /runtime-export-unsupported/);
  }
});

test('unreferenced assets never satisfy a missing contract', () => {
  const files = fixtureFiles({ incompatible: true });
  files.set('webview/assets/999999.abcdef.js', fixtureFiles().get(runtimePath));
  assert.throws(() => inspect(files), /adapter-modules-missing/);
});

test('external assets, traversal, unsupported CSP and nonunique HTML attributes fail closed', () => {
  for (const src of ['https://example.invalid/runtime.js', '/assets/../348410.abcdef0123.js', '//host/assets/348410.abcdef0123.js']) {
    const files = fixtureFiles(); files.set('webview/index.html', files.get('webview/index.html').replace('/assets/348410.abcdef0123.js', src));
    assert.throws(() => inspect(files), /script-source-unsupported/);
  }
  const blob = fixtureFiles(); blob.set('webview/index.html', blob.get('webview/index.html').replace("script-src 'self'", "script-src 'self' blob:"));
  assert.throws(() => inspect(blob), /live-csp-route-unverified/);
  const duplicate = fixtureFiles(); duplicate.set('webview/index.html', duplicate.get('webview/index.html').replace('type="module"', 'src="/assets/348410.abcdef0123.js"'));
  assert.throws(() => inspect(duplicate), /html-attribute-ambiguous/);
});

test('factory syntax is compiled but package code is never executed', () => {
  delete globalThis.__nextPromptStaticExecution;
  const files = changeRuntime(source => source.replace('let value={};', 'globalThis.__nextPromptStaticExecution=true;let value={};'));
  assert.equal(inspect(files).moduleIds.length, 7);
  assert.equal(globalThis.__nextPromptStaticExecution, undefined);
  assert.throws(() => inspect(changeRuntime(source => source.replace('let value={};', 'let value=;'))), /factory-syntax-unsupported/);
});

test('header sizes, truncated files, linked assets and out-of-range entries are rejected', async () => {
  await fixture(async resources => {
    const target = path.join(resources, 'webview.asar');
    const good = asarBuffer(fixtureFiles());
    const hugeHeader = Buffer.from(good); hugeHeader.writeUInt32LE(0x7fffffff, 4);
    for (const bytes of [good.subarray(0, 12), hugeHeader, good.subarray(0, good.length - 1)]) {
      await writeFile(target, bytes);
      assert.equal((await analyzeCompatibility({ resources, version: '26.1218.5643.0' })).compatible, false);
    }
    const originalHeader = JSON.parse(good.subarray(16, 16 + good.readUInt32LE(12)));
    const content = good.subarray(8 + good.readUInt32LE(4));
    const rewrite = header => {
      const json = Buffer.from(JSON.stringify(header)); const size = 4 + Math.ceil((json.length + 4) / 4) * 4;
      const first = Buffer.alloc(8 + size); first.writeUInt32LE(4); first.writeUInt32LE(size, 4); first.writeUInt32LE(size - 4, 8); first.writeUInt32LE(json.length, 12); json.copy(first, 16);
      return Buffer.concat([first, content]);
    };
    for (const edit of [entry => { entry.offset = '9007199254740992'; }, entry => { entry.size = 25 * 1024 * 1024; }, entry => { entry.link = '../outside'; }, entry => { entry.unpacked = true; }]) {
      const header = structuredClone(originalHeader); edit(header.files.webview.files.assets.files['348410.abcdef0123.js']);
      await writeFile(target, rewrite(header));
      assert.equal((await analyzeCompatibility({ resources, version: '26.1218.5643.0' })).compatible, false);
    }
  });
});

test('the CLI returns one JSON result with strict exit status and leaves resources untouched', async () => {
  await fixture(async resources => {
    const before = await readFile(path.join(resources, 'webview.asar'));
    const run = args => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', windowsHide: true });
    const ok = run(['--resources', resources, '--version', '26.1218.5643.0']);
    assert.equal(ok.status, 0); assert.equal(JSON.parse(ok.stdout).state, 'candidate'); assert.equal(ok.stderr, '');
    assert.deepEqual(await readFile(path.join(resources, 'webview.asar')), before);
    await createFixture(resources, { incompatible: true });
    const bad = run(['--resources', resources, '--version', '26.1218.5643.0']);
    assert.equal(bad.status, 21); assert.equal(JSON.parse(bad.stdout).compatible, false);
    for (const args of [[], ['--resources', resources, '--version', 'bad'], ['--resources', 'relative', '--version', '1.2.3.4'], ['--resources', resources, '--resources', resources]]) {
      const invalid = run(args); assert.equal(invalid.status, 64); assert.equal(JSON.parse(invalid.stdout).reason, 'invalid-arguments');
    }
  });
});

test('version parsing is numeric metadata only and missing resources cannot be whitelisted', async () => {
  for (const version of ['1.2.3', '1.2.3.4.5', '1.2.3.x', '1.2.3.65536', ' 1.2.3.4', '01.2.3.4']) assert.equal(validVersion(version), false);
  await fixture(async resources => {
    const result = await analyzeCompatibility({ resources: path.join(resources, 'missing'), version: '26.1215.9514.0' });
    assert.equal(result.compatible, false); assert.equal(result.reason, 'analysis-unavailable');
  });
});

test('the new profile follows the real two-stage startup graph and records its identity', async () => {
  const files = newFixtureFiles();
  const direct = inspect(files);
  assert.equal(direct.profile, 'codex-26.1218');
  assert.deepEqual(direct.moduleIds, ['zEAl', 'ppbW', 'J3me', 'tR6j', 'U8qn', 'B1S1', 'K9HU']);
  assert.equal(direct.scriptCount, 29);
  assert.deepEqual(direct.startup, { rootModule: 'yCWC', entryModule: 'CFFJ', applicationModule: 'wkLk' });
  await fixture(async resources => {
    await createFixture(resources, { profile: 'new' });
    const result = await analyzeCompatibility({ resources, version: '26.1218.5643.0' });
    assert.equal(result.compatible, true); assert.equal(result.staticProfile, 'codex-26.1218');
    const run = spawnSync(process.execPath, [cli, '--resources', resources, '--version', '26.1218.5643.0'], { encoding: 'utf8', windowsHide: true });
    assert.equal(run.status, 0); assert.equal(run.stderr, ''); assert.equal(JSON.parse(run.stdout).staticProfile, 'codex-26.1218');
  });
});

function changeNew(name, edit) {
  const files = newFixtureFiles(); files.set(name, edit(files.get(name))); return files;
}

test('only the directly executed awaited startup is accepted', () => {
  assert.throws(() => inspect(changeNew(newPaths.runtime, source => source.replace('var R=u.O', 'if(false) var R=u.O'))), /startup-dispatch-unverified/);
  assert.throws(() => inspect(changeNew(newPaths.runtime, source => source.replace('var R=u.O', 'async function unused(){var R=u.O').replace('export{p', '}export{p'))), /startup-dispatch-unverified/);
  const edge = 'await Promise.all([d.e(542424),d.e(916989),d.e(928612)]).then(()=>d("CFFJ"))';
  for (const replacement of [
    '(async function unused(){' + edge + '})',
    '(()=>{' + edge.replace('await ', '') + '})',
    'false&&' + edge,
  ]) assert.throws(() => inspect(changeNew(newPaths.runtime, source => source.replace(edge, replacement))), /startup-entry-edge-unverified/);
  assert.throws(() => inspect(changeNew(newPaths.entry, source => source.replace('let{initializeApp:e}', 'async function unused(){let{initializeApp:e}').replace('return e().finally(a.V)', 'return e().finally(a.V)}'))), /startup-application-edge-unverified/);
  assert.throws(() => inspect(changeNew(newPaths.entry, source => source.replace('let{initializeApp:e}', 'if(false){let{initializeApp:e}').replace('return e().finally(a.V)', 'return e().finally(a.V)}'))), /startup-application-edge-unverified/);
  assert.throws(() => inspect(changeNew(newPaths.entry, source => source.replace('return e().finally(a.V)', 'return null'))), /startup-application-edge-unverified/);
});

test('unreferenced lazy modules and incomplete mixed profiles do not authorize an adapter', () => {
  assert.throws(() => inspect(changeNew(newPaths.entry, source => source.replace('o.e(182679),', ''))), /adapter-modules-missing/);
  const decoy = newFixtureFiles({ incompatible: true });
  decoy.set('webview/assets/async/999999.0123456789.js', newFixtureFiles().get(newPaths.signal));
  assert.throws(() => inspect(decoy), /adapter-modules-missing/);
  assert.throws(() => inspect(changeNew(newPaths.common, source => source.replace('zEAl:', 'OMIV:'))), /adapter-modules-missing/);
  const both = newFixtureFiles();
  const legacy = /var modules=(\{.*\});export/.exec(fixtureFiles().get(runtimePath))[1];
  both.set(newPaths.runtime, both.get(newPaths.runtime) + ';var legacy=' + legacy + ';');
  assert.throws(() => inspect(both), /adapter-profiles-ambiguous/);
});

test('only the JavaScript URL constructor supplies hashes, with no duplicate or unsafe paths', () => {
  assert.throws(() => inspect(changeNew(newPaths.runtime, source => source.replace('182679:"594c9523ce",', '').replace('928612:"123456789abc"', '928612:"123456789abc",182679:"594c9523ce"'))), /startup-chunk-unmapped/);
  assert.throws(() => inspect(changeNew(newPaths.runtime, source => source.replace('182679:"594c9523ce"', '182679:"594c9523ce",182679:"0000000000"'))), /chunk-manifest-ambiguous/);
  assert.throws(() => inspect(changeNew(newPaths.runtime, source => source.replace('182679:"594c9523ce"', '182679:"594c9523ce",90000:"0000000000",90e3:"0000000000"'))), /chunk-manifest-ambiguous/);
  assert.throws(() => inspect(changeNew(newPaths.runtime, source => source.replace('182679:"594c9523ce"', '182679:"0000000000"'))), /startup-assets-missing/);
  assert.throws(() => inspect(changeNew(newPaths.runtime, source => source.replace('assets/async/${e}', 'assets/async/../${e}'))), /chunk-manifest-unsupported/);
  assert.throws(() => inspect(changeNew(newPaths.runtime, source => source.replace('182679:"594c9523ce"', '182679:"594c9523ce00"'))), /chunk-manifest-ambiguous/);
  assert.equal(inspect(changeNew(newPaths.runtime, source => source.replace('182679:"594c9523ce"', '182679:"594c9523ce",12e3:"0000000000"'))).profile, 'codex-26.1218');
});

test('CSS-only chunks require the actual finite loader branch and its expansion is bounded', () => {
  assert.throws(() => inspect(changeNew(newPaths.runtime, source => source.replace('u.f.j=function', 'u.f.unused=function'))), /startup-chunk-unmapped/);
  assert.throws(() => inspect(changeNew(newPaths.runtime, source => source.replace('9(28612)', '9(28613)'))), /startup-chunk-unmapped/);
  const alternatives = Array.from({ length: 65 }, (_, i) => String(i + 1)).join('|');
  assert.throws(() => inspect(changeNew(newPaths.runtime, source => source.replace('9(28612)', `(${alternatives})(${alternatives})`))), /chunk-loader-limit/);
});

test('regular expressions and nested objects cannot manufacture module factories', () => {
  const factory = fixtureFiles().get(runtimePath).match(/dlg1\(e,t,n\)\{.*?let value=\{\};\}/)[0];
  for (const prefix of ['if(true)', 'if(true){}', '{}', 'if(true) if(false){} else{}']) {
    const files = changeRuntime(source => source.replace('dlg1(e,t,n)', 'missingSignal(e,t,n)') + `;${prefix} /x,${factory}/;`);
    assert.throws(() => inspect(files), /adapter-modules-missing/);
  }
  assert.throws(() => inspect(changeRuntime(source => source.replace('dlg1(e,t,n)', 'missingSignal(e,t,n)') + `;function unused(){const nested={${factory}}}`)), /adapter-modules-missing/);
});

test('new package syntax is parsed without running its code and excessive nesting is rejected', () => {
  delete globalThis.__nextPromptStaticExecution;
  assert.equal(inspect(changeNew(newPaths.signal, source => source + ';globalThis.__nextPromptStaticExecution=true;')).profile, 'codex-26.1218');
  assert.equal(globalThis.__nextPromptStaticExecution, undefined);
  assert.throws(() => inspect(changeRuntime(source => source + ';' + '('.repeat(300) + '1' + ')'.repeat(300))), /source-syntax-limit/);
});
test('unconditional exits before startup registration or initialization stop reachability', () => {
  for (const exit of ['return;', 'throw Error("stopped");', '{return;}', '{{throw Error("stopped");}}']) {
    assert.throws(() => inspect(changeNew(newPaths.runtime, source => source.replace('yCWC(e,a,d){d.a', `yCWC(e,a,d){${exit}d.a`))), /startup-entry-edge-unverified/);
    assert.throws(() => inspect(changeNew(newPaths.runtime, source => source.replace('try{await', `try{${exit}await`))), /startup-entry-edge-unverified/);
    assert.throws(() => inspect(changeNew(newPaths.entry, source => source.replace('(async function(){', `(async function(){${exit}`))), /startup-application-edge-unverified/);
  }
  assert.throws(() => inspect(changeNew(newPaths.runtime, source => source.replace('var R=u.O', 'throw Error("stopped");var R=u.O'))), /startup-dispatch-unverified/);
});

test('a lazy chunk cannot supply roles from an unrelated top-level object', () => {
  const files = newFixtureFiles();
  const real = files.get(newPaths.signal);
  files.set(newPaths.signal, real.replace('export const __webpack_modules__=', 'const unrelated=')
    + ';export const __webpack_modules__={};');
  assert.throws(() => inspect(files), /adapter-modules-missing/);
});