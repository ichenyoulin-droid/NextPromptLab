import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export function fixtureFiles({ incompatible = false, profile = 'old' } = {}) {
  if (profile === 'new') return newFixtureFiles({ incompatible });
  const ids = { OMIV: 'J', dlg1: 'S', GaA7: 'appServices', Dgwo: 'V', RxZZ: 'C', B4HU: 'W', OWtl: 'u' };
  const factories = Object.entries(ids).map(([id, key]) => {
    const extra = id === 'dlg1' ? 'let flag="4290031608";let service=n.appServices.cumberbatch;'
      : id === 'B4HU' ? 'let preference="composer-predictions-enabled";' : '';
    return `${id}(e,t,n){n.d(t,{},{${key}:function(){return value}});${extra}let value={};}`;
  }).join(',');
  const runtime = 'var req={j:"348410"};req.j="348410";var modules={' + factories + '};export{req as __webpack_require__};';
  return new Map([
    ['webview/index.html', '<!doctype html><meta http-equiv="Content-Security-Policy" content="script-src \'self\'"><script type="module" src="/assets/348410.abcdef0123.js"></script>'],
    ['webview/assets/348410.abcdef0123.js', incompatible ? runtime.replace('dlg1(e,t,n)', 'newSignal(e,t,n)') : runtime],
  ]);
}

export const newPaths = Object.freeze({
  runtime: 'webview/assets/348410.abcdef0123.js',
  settings: 'webview/assets/446058.abcdef0124.js',
  entry: 'webview/assets/async/916989.cd680a297f.js',
  common: 'webview/assets/async/182679.594c9523ce.js',
  signal: 'webview/assets/async/509236.0c1e093da6.js',
  application: 'webview/assets/async/116919.c2f0601a8e.js',
});

export function newFixtureFiles({ incompatible = false } = {}) {
  const chunk = (id, factories) => `export const __rspack_esm_ids=[${id}];export const __webpack_modules__={${factories}};`;
  const role = (id, key, extra = '', wrapped = true) => wrapped
    ? `${id}:(function(e,t,n){n.d(t,{},{${key}:function(){return value}});${extra}let value={};})`
    : `${id}(e,t,n){n.d(t,{},{${key}:function(){return value}});${extra}let value={};}`;
  const runtime = 'var u=function(id){return id},o={'
    + role('J3me', 'appServices', '', false)
    + ',yCWC(e,a,d){d.a(e,async function(e,a){try{await Promise.resolve().then(()=>d("J3me")),await Promise.all([d.e(542424),d.e(916989),d.e(928612)]).then(()=>d("CFFJ")),a()}catch(e){a(e)}},1)}};'
    + 'var p=u;u.j="348410";'
    + 'u.u=e=>542424===e?`assets/${e}.688a397e46.js`:`assets/async/${e}.${((__codex_chunks_21148 ??= {916989:"cd680a297f",182679:"594c9523ce",509236:"0c1e093da6",116919:"c2f0601a8e"}))[e]}.js`;'
    + 'u.miniCssF=e=>`assets/async/${((__codex_chunks_206896 ??= {928612:"123456789abc"}))[e]}.css`;'
    + 'u.f={};u.f.j=function(e,a){var d=u.o(s,e)?s[e]:void 0;if(0!==d)if(d)a.push(d[1]);else if(/^(9(28612))$/.test(e))s[e]=0;else{var f=import("../"+u.u(e)).then(i);a.push(f)}};'
    + 'var R=u.O(void 0,["446058"],()=>R=u("yCWC"));R=u.O(R),R=await R;export{p as __webpack_require__};var __codex_chunks_21148;var __codex_chunks_206896;';
  const files = new Map([
    [newPaths.runtime, runtime],
    [newPaths.settings, chunk(446058, role('B1S1', 'W', 'let preference="composer-predictions-enabled";'))],
    ['webview/assets/542424.688a397e46.js', chunk(542424, 'helper(e,t,n){}')],
    [newPaths.entry, chunk(916989, 'CFFJ(e,t,o){(async function(){if(t.dictation){return null}let{initializeApp:e}=await Promise.all([o.e(182679),o.e(509236),o.e(116919)]).then(()=>o("wkLk"));return e().finally(a.V)})().then(e=>i.render(e))}')],
    [newPaths.common, chunk(182679, [role('zEAl', 'J'), role('tR6j', 'V', 'let message=`AppServerManager RPC is unavailable for hostId: ${e}`;'), role('U8qn', 'C'), role('K9HU', 'u')].join(','))],
    [newPaths.signal, chunk(509236, role(incompatible ? 'missingSignal' : 'ppbW', 'S', 'let flag="4290031608";let service=n.appServices.cumberbatch;'))],
    [newPaths.application, chunk(116919, role('wkLk', 'initializeApp'))],
  ]);
  const entries = [newPaths.settings, newPaths.runtime];
  for (let i = 0; i < 22; i++) {
    const name = `webview/assets/${100000 + i}.0000000000.js`;
    files.set(name, chunk(100000 + i, '')); entries.push(name);
  }
  files.set('webview/index.html', '<!doctype html><meta http-equiv="Content-Security-Policy" content="script-src \'self\'">'
    + entries.map(name => `<script type="module" src="/${name.slice(8)}"></script>`).join(''));
  return files;
}
export function asarBuffer(files) {
  const header = { files: {} }, payload = [];
  let offset = 0;
  for (const [name, value] of files) {
    const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value);
    const parts = name.split('/');
    let folder = header;
    for (const part of parts.slice(0, -1)) folder = folder.files[part] ??= { files: {} };
    folder.files[parts.at(-1)] = { size: bytes.length, offset: String(offset) };
    payload.push(bytes); offset += bytes.length;
  }
  const json = Buffer.from(JSON.stringify(header));
  const headerSize = 4 + Math.ceil((json.length + 4) / 4) * 4;
  const start = Buffer.alloc(8 + headerSize);
  start.writeUInt32LE(4, 0); start.writeUInt32LE(headerSize, 4);
  start.writeUInt32LE(headerSize - 4, 8); start.writeUInt32LE(json.length, 12); json.copy(start, 16);
  return Buffer.concat([start, ...payload]);
}

export async function createFixture(resources, options) {
  await mkdir(resources, { recursive: true });
  await writeFile(path.join(resources, 'webview.asar'), asarBuffer(fixtureFiles(options)));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if ((args.length !== 2 && args.length !== 3) || args[0] !== '--resources' || !path.isAbsolute(args[1])
    || (args[2] && args[2] !== '--incompatible')) { process.exitCode = 64; }
  else { await createFixture(args[1], { incompatible: args[2] === '--incompatible' }); console.log('Fixture created.'); }
}
