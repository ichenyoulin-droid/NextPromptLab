import { open, lstat } from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { Parser } from './vendor/acorn.mjs';
import { validatePredictionContracts } from './live-controller.mjs';
import { readFileSync } from 'node:fs';

export const ADAPTER = 'nextpromptlab-live-v4';
const LIMITS = Object.freeze({ header: 8 * 1024 * 1024, html: 256 * 1024, asset: 24 * 1024 * 1024, total: 64 * 1024 * 1024, scripts: 128, factory: 1024 * 1024, factoryNodes: 1000000, sourceTokens: 16000000, sourceNodes: 6000000, depth: 256 });
const contractText = readFileSync(new URL('./runtime/cockpit/prediction-contracts.json', import.meta.url), 'utf8').replace(/^\uFEFF/, '');
const CONTRACTS = validatePredictionContracts(JSON.parse(contractText));
if (CONTRACTS.schemaVersion !== 1 || CONTRACTS.runtime?.moduleId !== '348410' || !Array.isArray(CONTRACTS.profiles)) throw Error('contract-config-invalid');
const WANTED = new Set(CONTRACTS.profiles.flatMap(profile => [...Object.values(profile.roles).map(role => role.module), ...Object.values(profile.startup ?? {})]));
const utf8 = new TextDecoder('utf-8', { fatal: true });
const reason = value => { throw new Error(value); };

export function validVersion(value) {
  return typeof value === 'string' && /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/.test(value)
    && value.split('.').every(part => Number(part) <= 65535);
}

async function readExact(file, size, offset) {
  const result = Buffer.alloc(size);
  let read = 0;
  while (read < size) {
    const next = await file.read(result, read, size - read, offset + read);
    if (!next.bytesRead) reason('archive-truncated');
    read += next.bytesRead;
  }
  return result;
}

async function archiveReader(resources) {
  const archivePath = path.join(resources, 'webview.asar');
  if (!(await lstat(resources)).isDirectory()) reason('resources-not-directory');
  const info = await lstat(archivePath);
  if (!info.isFile() || info.isSymbolicLink()) reason('archive-not-regular');
  const file = await open(archivePath, 'r');
  try {
    const before = await file.stat();
    const first = await readExact(file, 16, 0);
    const headerSize = first.readUInt32LE(4), jsonSize = first.readUInt32LE(12);
    if (first.readUInt32LE(0) !== 4 || headerSize < 8 || headerSize > LIMITS.header
      || first.readUInt32LE(8) !== headerSize - 4 || !jsonSize || jsonSize > headerSize - 8
      || headerSize !== 4 + Math.ceil((jsonSize + 4) / 4) * 4
      || 8 + headerSize > before.size) reason('archive-header-invalid');
    const header = JSON.parse(utf8.decode(await readExact(file, jsonSize, 16)));
    const base = 8 + headerSize;
    let total = 0;
    return {
      async read(name, maximum) {
        let entry = header;
        for (const component of name.split('/')) {
          if (!entry || !Object.hasOwn(entry, 'files') || !Object.hasOwn(entry.files, component)) reason('asset-missing');
          entry = entry.files[component];
        }
        if (!entry || entry.unpacked || entry.link || entry.files) reason('asset-storage-unsupported');
        if (!Number.isSafeInteger(entry.size) || entry.size < 1 || entry.size > maximum
          || typeof entry.offset !== 'string' || !/^(?:0|[1-9]\d*)$/.test(entry.offset)) reason('asset-range-invalid');
        const offset = Number(entry.offset);
        if (!Number.isSafeInteger(offset) || offset < 0 || base + offset + entry.size > before.size) reason('asset-range-invalid');
        total += entry.size;
        if (total > LIMITS.total) reason('asset-total-limit');
        return await readExact(file, entry.size, base + offset);
      },
      async unchanged() {
        const after = await file.stat();
        const current = await lstat(archivePath);
        // Compare like-for-like APIs. A filesystem filter may expose an on-disk
        // container size through lstat and a logical size through an open handle.
        return before.size === after.size && before.mtimeMs === after.mtimeMs && before.ino === after.ino
          && info.ino === current.ino && info.size === current.size && info.mtimeMs === current.mtimeMs
          && before.ino === current.ino;
      },
      close: () => file.close(),
    };
  } catch (error) { await file.close(); throw error; }
}

function attributes(text) {
  const values = new Map();
  const pattern = /\b([\w-]+)\s*=\s*(["'])(.*?)\2/g;
  for (const match of text.matchAll(pattern)) {
    const key = match[1].toLowerCase();
    if (values.has(key)) reason('html-attribute-ambiguous');
    values.set(key, match[3]);
  }
  return values;
}

function pageEntries(html) {
  const source = html.replace(/<!--[\s\S]*?-->/g, '');
  const entries = [];
  for (const match of source.matchAll(/<script\b([^>]*)>/gi)) {
    const attrs = attributes(match[1]);
    if (!attrs.has('src')) { if (/\bsrc\s*=/i.test(match[1])) reason('script-source-unsupported'); continue; }
    const value = attrs.get('src');
    if (!/^(?:\/|\.\/)?assets\/\d+\.[a-f0-9]+\.js$/.test(value)) reason('script-source-unsupported');
    entries.push(value.replace(/^(?:\/|\.\/)/, ''));
  }
  if (!entries.length || entries.length > LIMITS.scripts) reason('script-count-unsupported');
  if (new Set(entries).size !== entries.length) reason('script-source-duplicate');
  const runtime = entries.filter(value => /^assets\/348410\.[a-f0-9]+\.js$/.test(value));
  if (runtime.length !== 1) reason('runtime-entry-unsupported');
  let strict = false;
  for (const match of source.matchAll(/<meta\b([^>]*)>/gi)) {
    const attrs = attributes(match[1]);
    if (attrs.get('http-equiv')?.toLowerCase() !== 'content-security-policy') continue;
    const directives = (attrs.get('content') ?? '').toLowerCase().split(';').map(value => value.trim().split(/\s+/));
    const find = name => directives.find(([key]) => key === name);
    const scripts = find('script-src-elem') ?? find('script-src') ?? find('default-src');
    if (scripts && !scripts.includes('blob:')) strict = true;
  }
  if (!strict) reason('live-csp-route-unverified');
  return { entries, runtime: runtime[0] };
}

// Parse package code as data. No factory, import, getter or package expression
// is evaluated. Acorn supplies JavaScript's regex/template context correctly.
class BoundedParser extends Parser {
  parseObj(...args) {
    this.nplObjectDepth = (this.nplObjectDepth ?? 0) + 1;
    try { return super.parseObj(...args); } finally { this.nplObjectDepth--; }
  }
  parsePropertyValue(property, ...args) {
    const result = super.parsePropertyValue(property, ...args);
    // Rspack's module table is a top-level object. Discard unrelated factory
    // bodies after parsing, while keeping the requested factories intact.
    const name = property.computed ? null : property.key?.name ?? property.key?.value;
    if (this.nplObjectDepth === 1 && !WANTED.has(name) && property.value?.type === 'FunctionExpression')
      property.value.body = { type: 'BlockStatement', body: [], start: property.value.body.start, end: property.value.body.end };
    return result;
  }
  finishNode(...args) { this.checkNodeBudget(); return super.finishNode(...args); }
  finishNodeAt(...args) { this.checkNodeBudget(); return super.finishNodeAt(...args); }
  checkNodeBudget() { if ((this.nplNodes = (this.nplNodes ?? 0) + 1) > LIMITS.sourceNodes) reason('source-node-limit'); }
}
const id = (node, name) => node?.type === 'Identifier' && (name === undefined || node.name === name);
const literal = (node, value) => node?.type === 'Literal' && (value === undefined || node.value === value);
const member = (node, object, name) => node?.type === 'MemberExpression' && !node.computed
  && id(node.object, object) && id(node.property, name);
const propertyName = node => !node.computed && (id(node.key) ? node.key.name : literal(node.key) ? String(node.key.value) : null);
const sequence = node => node?.type === 'SequenceExpression' ? node.expressions.flatMap(sequence) : node ? [node] : [];
const isAbrupt = statement => statement && (['ReturnStatement', 'ThrowStatement', 'BreakStatement', 'ContinueStatement'].includes(statement.type)
  || statement.type === 'BlockStatement' && isAbrupt(reachableStatements(statement.body).at(-1)));
const reachableStatements = body => {
  const result = [];
  for (const statement of body) {
    result.push(statement);
    if (isAbrupt(statement)) break;
  }
  return result;
};
const directExpressions = body => reachableStatements(body).flatMap(statement => statement.type === 'ExpressionStatement' ? sequence(statement.expression) : []);
const executedExpressions = body => reachableStatements(body).flatMap(statement => statement.type === 'ExpressionStatement' ? sequence(statement.expression)
  : statement.type === 'VariableDeclaration' ? statement.declarations.flatMap(declaration => sequence(declaration.init))
    : statement.type === 'IfStatement' ? sequence(statement.test) : []);

function parseSource(source, cache) {
  let result = cache.get(source);
  if (result) return result;
  let tokens = 0, depth = 0, program;
  try {
    program = BoundedParser.parse(source, { ecmaVersion: 'latest', sourceType: 'module', onToken(token) {
      if (++tokens > LIMITS.sourceTokens) reason('source-token-limit');
      if (['(', '[', '{', '${'].includes(token.type.label)) { if (++depth > LIMITS.depth) reason('source-syntax-limit'); }
      else if ([')', ']', '}'].includes(token.type.label)) depth--;
    } });
  } catch (error) {
    if (/^source-[a-z-]+$/.test(error.message)) throw error;
    reason('factory-syntax-unsupported');
  }
  const found = new Map();
  const hasChunkModuleTable = program.body.some(statement => statement.type === 'ExportNamedDeclaration'
    && statement.declaration?.type === 'VariableDeclaration' && statement.declaration.declarations.some(item => id(item.id, '__webpack_modules__')));
  for (const statement of program.body) {
    const declaration = statement.type === 'ExportNamedDeclaration' ? statement.declaration : statement;
    if (declaration?.type !== 'VariableDeclaration') continue;
    for (const item of declaration.declarations) {
      if (item.init?.type !== 'ObjectExpression' || hasChunkModuleTable && (statement.type !== 'ExportNamedDeclaration' || !id(item.id, '__webpack_modules__'))) continue;
      for (const property of item.init.properties) {
        const name = propertyName(property), value = property.value;
        if (!WANTED.has(name) || value?.type !== 'FunctionExpression' || value.params.length !== 3 || !value.params.every(param => id(param))) continue;
        if (value.end - value.start > LIMITS.factory || new Set(value.params.map(param => param.name)).size !== 3) reason('factory-syntax-unsupported');
        const values = found.get(name) ?? [];
        values.push({ params: value.params.map(param => param.name), node: value, original: source, source: source.slice(value.body.start, value.body.end) });
        found.set(name, values);
      }
    }
  }
  // Retain only requested factory subtrees for lazy assets, not their entire AST.
  result = { found, program: source.includes('__webpack_require__') ? program : null };
  cache.set(source, result);
  return result;
}
function factories(source, wanted, cache) {
  return source.includes(wanted) ? parseSource(source, cache).found.get(wanted) ?? [] : [];
}
function singleFactory(paths, sources, module, cache) {
  const matches = paths.flatMap(name => factories(sources.get(name) ?? '', module, cache));
  if (!matches.length) reason('adapter-modules-missing');
  if (matches.length !== 1) reason('adapter-modules-ambiguous');
  return matches[0];
}
function hasExport(factory, exported) {
  return directExpressions(factory.node.body.body).some(call => call.type === 'CallExpression'
    && member(call.callee, factory.params[2], 'd') && id(call.arguments[0], factory.params[1])
    && call.arguments.slice(1).some(object => object?.type === 'ObjectExpression'
      && object.properties.some(property => propertyName(property) === exported)));
}
function walk(node, visit) {
  const stack = [node]; let count = 0;
  while (stack.length) {
    const current = stack.pop();
    if (!current || typeof current !== 'object' || typeof current.type !== 'string') continue;
    if (++count > LIMITS.factoryNodes) reason('factory-node-limit');
    visit(current);
    for (const value of Object.values(current)) {
      if (Array.isArray(value)) { for (const child of value) if (child?.type) stack.push(child); }
      else if (value?.type) stack.push(value);
    }
  }
}
function runtimeInfo(page, sources, cache) {
  const source = sources.get(page.runtime);
  if (typeof source !== 'string') reason('runtime-export-unsupported');
  const program = parseSource(source, cache).program;
  if (!program) reason('runtime-export-unsupported');
  const exports = program.body.filter(node => node.type === 'ExportNamedDeclaration').flatMap(node => node.specifiers)
    .filter(specifier => id(specifier.exported, '__webpack_require__'));
  const expressions = executedExpressions(program.body);
  const identities = expressions.filter(node => node.type === 'AssignmentExpression' && node.operator === '='
    && node.left.type === 'MemberExpression' && !node.left.computed && id(node.left.property, 'j')
    && id(node.left.object) && literal(node.right, CONTRACTS.runtime.moduleId));
  if (exports.length !== 1 || identities.length !== 1) reason('runtime-export-unsupported');
  const require = identities[0].left.object.name, exported = exports[0].local.name;
  if (exported !== require && !program.body.some(statement => statement.type === 'VariableDeclaration'
    && statement.declarations.some(declaration => id(declaration.id, exported) && id(declaration.init, require)))) reason('runtime-export-unsupported');
  return { source, program, expressions, require };
}
function requireCall(node, require, target) {
  return node?.type === 'CallExpression' && id(node.callee, require) && node.arguments.length === 1 && literal(node.arguments[0], target);
}
function startupDispatch(runtime, root) {
  const matches = reachableStatements(runtime.program.body).filter((statement, index, body) => {
    if (statement.type !== 'VariableDeclaration' || statement.declarations.length !== 1) return false;
    const declaration = statement.declarations[0], call = declaration.init, variable = declaration.id.name;
    if (!id(declaration.id) || call?.type !== 'CallExpression' || !member(call.callee, runtime.require, 'O') || call.arguments.length !== 3) return false;
    const [zero, dependencies, callback] = call.arguments;
    if (zero?.type !== 'UnaryExpression' || zero.operator !== 'void' || !literal(zero.argument, 0)
      || dependencies?.type !== 'ArrayExpression' || !dependencies.elements.every(node => literal(node) && /^\d+$/.test(node.value))
      || callback?.type !== 'ArrowFunctionExpression' || callback.params.length || callback.body.type !== 'AssignmentExpression'
      || callback.body.operator !== '=' || !id(callback.body.left, variable) || !requireCall(callback.body.right, runtime.require, root)) return false;
    const next = body[index + 1];
    if (next?.type !== 'ExpressionStatement') return false;
    const continuation = sequence(next.expression);
    return continuation.length === 2 && continuation.every(node => node.type === 'AssignmentExpression' && node.operator === '=' && id(node.left, variable))
      && continuation[0].right.type === 'CallExpression' && member(continuation[0].right.callee, runtime.require, 'O')
      && continuation[0].right.arguments.length === 1 && id(continuation[0].right.arguments[0], variable)
      && continuation[1].right.type === 'AwaitExpression' && id(continuation[1].right.argument, variable);
  });
  if (matches.length !== 1) reason('startup-dispatch-unverified');
}
function chunkManifest(runtime) {
  const assignments = runtime.expressions.filter(node => node.type === 'AssignmentExpression' && node.operator === '=' && member(node.left, runtime.require, 'u'));
  if (assignments.length !== 1) reason('chunk-manifest-unsupported');
  const fn = assignments[0].right, branch = fn.body, parameter = fn.params?.[0]?.name;
  if (fn.type !== 'ArrowFunctionExpression' || fn.params.length !== 1 || !id(fn.params[0]) || branch.type !== 'ConditionalExpression'
    || branch.test.type !== 'BinaryExpression' || branch.test.operator !== '===' || !literal(branch.test.left)
    || !Number.isSafeInteger(branch.test.left.value) || !id(branch.test.right, parameter)) reason('chunk-manifest-unsupported');
  const direct = branch.consequent, lazy = branch.alternate;
  if (direct.type !== 'TemplateLiteral' || direct.expressions.length !== 1 || !id(direct.expressions[0], parameter)
    || direct.quasis[0].value.raw !== 'assets/' || !/^\.[a-f0-9]{10}\.js$/.test(direct.quasis[1].value.raw)
    || lazy.type !== 'TemplateLiteral' || lazy.expressions.length !== 2 || !id(lazy.expressions[0], parameter)
    || lazy.quasis.map(node => node.value.raw).join('|') !== 'assets/async/|.|.js') reason('chunk-manifest-unsupported');
  const lookup = lazy.expressions[1], assignment = lookup.object;
  if (lookup.type !== 'MemberExpression' || !lookup.computed || !id(lookup.property, parameter)
    || assignment?.type !== 'AssignmentExpression' || assignment.operator !== '??='
    || !id(assignment.left) || !/^__codex_chunks_\d+$/.test(assignment.left.name) || assignment.right.type !== 'ObjectExpression') reason('chunk-manifest-unsupported');
  const hashes = new Map(), directId = String(branch.test.left.value);
  if (assignment.right.properties.length > 16000) reason('chunk-manifest-limit');
  for (const property of assignment.right.properties) {
    const key = property.key?.value, hash = property.value?.value;
    if (property.type !== 'Property' || property.computed || !literal(property.key) || !Number.isSafeInteger(key) || key < 0 || key > 1000000000
      || !literal(property.value) || typeof hash !== 'string' || !/^[a-f0-9]{10}$/.test(hash) || hashes.has(String(key)) || String(key) === directId) reason('chunk-manifest-ambiguous');
    hashes.set(String(key), `assets/async/${key}.${hash}.js`);
  }
  hashes.set(directId, `assets/${directId}${direct.quasis[1].value.raw}`);
  return hashes;
}
const escape = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
function emptyJavaScriptChunks(runtime) {
  const req = escape(runtime.require);
  const pattern = new RegExp('^' + req + '\\.f\\.j=function\\(([\\w$]+),([\\w$]+)\\)\\{var ([\\w$]+)=' + req
    + '\\.o\\(([\\w$]+),\\1\\)\\?\\4\\[\\1\\]:void 0;if\\(0!==\\3\\)if\\(\\3\\)\\2\\.push\\(\\3\\[1\\]\\);else if\\(/\\^\\(([0-9()|]+)\\)\\$/\\.test\\(\\1\\)\\)\\4\\[\\1\\]=0;else\\{var [\\w$]+=import\\("\\.\\./"\\+' + req + '\\.u\\(\\1\\)\\)');
  const matches = runtime.expressions.filter(node => node.type === 'AssignmentExpression' && node.operator === '='
    && node.left.type === 'MemberExpression' && !node.left.computed && id(node.left.property, 'j') && member(node.left.object, runtime.require, 'f'))
    .map(node => pattern.exec(runtime.source.slice(node.start, node.end))).filter(Boolean);
  if (!matches.length) return new Set();
  if (matches.length !== 1) reason('chunk-loader-ambiguous');
  const expression = matches[0][5]; let cursor = 0;
  const expand = depth => {
    if (depth > 16) reason('chunk-loader-unsupported');
    let alternatives = [], values = [''];
    while (cursor < expression.length && expression[cursor] !== ')') {
      const char = expression[cursor++];
      if (char === '|') { alternatives.push(...values); values = ['']; continue; }
      const suffixes = char === '(' ? expand(depth + 1) : [char];
      if (char === '(' && expression[cursor++] !== ')') reason('chunk-loader-unsupported');
      if (values.length * suffixes.length + alternatives.length > 4096) reason('chunk-loader-limit');
      values = values.flatMap(prefix => suffixes.map(suffix => prefix + suffix));
      if (values.some(value => value.length > 10)) reason('chunk-loader-limit');
    }
    return [...alternatives, ...values];
  };
  const values = expand(0);
  if (cursor !== expression.length || values.some(value => !/^(?:0|[1-9]\d*)$/.test(value))) reason('chunk-loader-unsupported');
  return new Set(values);
}
function awaitedImports(node, require, target) {
  const call = node?.type === 'AwaitExpression' ? node.argument : null;
  if (call?.type !== 'CallExpression' || call.arguments.length !== 1 || call.callee.type !== 'MemberExpression'
    || call.callee.computed || !id(call.callee.property, 'then')) return null;
  const callback = call.arguments[0], all = call.callee.object;
  if (callback?.type !== 'ArrowFunctionExpression' || callback.params.length || !requireCall(callback.body, require, target)
    || all?.type !== 'CallExpression' || !member(all.callee, 'Promise', 'all') || all.arguments.length !== 1 || all.arguments[0].type !== 'ArrayExpression') return null;
  const elements = all.arguments[0].elements;
  if (!elements.length || elements.length > LIMITS.scripts || !elements.every(element => element?.type === 'CallExpression'
    && member(element.callee, require, 'e') && element.arguments.length === 1 && literal(element.arguments[0])
    && Number.isSafeInteger(element.arguments[0].value) && element.arguments[0].value >= 0)) reason('startup-chunks-ambiguous');
  const ids = elements.map(element => String(element.arguments[0].value));
  if (new Set(ids).size !== ids.length) reason('startup-chunks-ambiguous');
  return ids;
}
function startupEdge(factory, target, application = false) {
  const require = factory.params[2], expressions = directExpressions(factory.node.body.body), matches = [];
  if (!application) {
    for (const call of expressions) {
      if (call.type !== 'CallExpression' || !member(call.callee, require, 'a') || call.arguments.length !== 3
        || !id(call.arguments[0], factory.params[0]) || !literal(call.arguments[2], 1)) continue;
      const fn = call.arguments[1];
      if (fn?.type !== 'FunctionExpression' || !fn.async || fn.body.body.length !== 1 || fn.body.body[0].type !== 'TryStatement') continue;
      for (const expression of directExpressions(fn.body.body[0].block.body)) {
        const ids = awaitedImports(expression, require, target); if (ids) matches.push(ids);
      }
    }
  } else {
    for (const call of expressions) {
      if (call.type !== 'CallExpression' || call.callee.type !== 'MemberExpression' || call.callee.computed || !id(call.callee.property, 'then')) continue;
      const invocation = call.callee.object, fn = invocation?.callee;
      if (invocation?.type !== 'CallExpression' || invocation.arguments.length || fn?.type !== 'FunctionExpression' || !fn.async || fn.params.length) continue;
      const statements = reachableStatements(fn.body.body);
      for (let i = 0; i < statements.length; i++) {
        const statement = statements[i];
        if (statement.type !== 'VariableDeclaration' || statement.declarations.length !== 1) continue;
        const declaration = statement.declarations[0], binding = declaration.id;
        if (binding.type !== 'ObjectPattern' || binding.properties.length !== 1 || propertyName(binding.properties[0]) !== 'initializeApp' || !id(binding.properties[0].value)) continue;
        const ids = awaitedImports(declaration.init, require, target), next = statements[i + 1], returned = next?.argument;
        if (!ids || next?.type !== 'ReturnStatement' || returned?.type !== 'CallExpression' || returned.callee.type !== 'MemberExpression'
          || returned.callee.computed || !id(returned.callee.property, 'finally') || returned.callee.object.type !== 'CallExpression'
          || !id(returned.callee.object.callee, binding.properties[0].value.name) || returned.callee.object.arguments.length) continue;
        matches.push(ids);
      }
    }
  }
  if (matches.length !== 1) reason(application ? 'startup-application-edge-unverified' : 'startup-entry-edge-unverified');
  return matches[0];
}
function startupPlan(profile, page, sources, cache, runtime) {
  if (!profile.startup) return { paths: page.entries, needed: [] };
  const { rootModule, entryModule, applicationModule } = profile.startup;
  const roots = page.entries.flatMap(name => factories(sources.get(name) ?? '', rootModule, cache));
  if (!roots.length) return { inactive: true, paths: [], needed: [] };
  if (roots.length !== 1) reason('startup-root-ambiguous');
  startupDispatch(runtime, rootModule);
  const manifest = chunkManifest(runtime), empty = emptyJavaScriptChunks(runtime);
  const pathsFor = ids => ids.flatMap(id => manifest.has(id) ? [manifest.get(id)] : empty.has(id) ? [] : reason('startup-chunk-unmapped'));
  let paths = [...new Set([...page.entries, ...pathsFor(startupEdge(roots[0], entryModule))])];
  let needed = paths.filter(name => !sources.has(name));
  if (needed.length) return { paths, needed };
  const entry = singleFactory(paths, sources, entryModule, cache);
  paths = [...new Set([...paths, ...pathsFor(startupEdge(entry, applicationModule, true))])];
  if (paths.length > LIMITS.scripts) reason('script-count-unsupported');
  needed = paths.filter(name => !sources.has(name));
  if (needed.length) return { paths, needed };
  if (!hasExport(singleFactory(paths, sources, applicationModule, cache), 'initializeApp')) reason('startup-application-export-mismatch');
  return { paths, needed, startup: { rootModule, entryModule, applicationModule } };
}
function checkProfile(profile, paths, sources, cache) {
  const found = {};
  for (const [role, binding] of Object.entries(profile.roles)) {
    const factory = singleFactory(paths, sources, binding.module, cache);
    if (!hasExport(factory, binding.export)) reason('adapter-export-mismatch');
    const nodes = []; walk(factory.node.body, node => nodes.push(node));
    if (['signal', 'settings'].includes(role) && nodes.some(node => node.type === 'TemplateLiteral')) reason('factory-syntax-unsupported');
    found[role] = { factory, nodes };
  }
  for (const [role, anchors] of Object.entries(profile.anchors)) {
    const { factory, nodes } = found[role];
    for (const anchor of anchors) {
      const valid = anchor === 'appServices.cumberbatch'
        ? nodes.some(node => node.type === 'MemberExpression' && !node.computed && id(node.property, 'cumberbatch')
          && node.object.type === 'MemberExpression' && !node.object.computed && id(node.object.property, 'appServices'))
        : nodes.some(node => literal(node, anchor.replace(/^"|"$/g, '')));
      if (!valid || !factory.source.includes(anchor)) reason(role === 'settings' ? 'prediction-preference-contract-mismatch' : 'prediction-signal-contract-mismatch');
    }
  }
}
export function inspectSources(html, sources, cache = new Map()) {
  const page = pageEntries(html), runtime = runtimeInfo(page, sources, cache);
  const matches = [], errors = [];
  for (const profile of CONTRACTS.profiles) {
    try {
      const plan = startupPlan(profile, page, sources, cache, runtime);
      if (plan.inactive) continue;
      if (plan.needed.length) reason('startup-assets-missing');
      checkProfile(profile, plan.paths, sources, cache);
      matches.push({ profile: profile.id, runtime: page.runtime, moduleIds: Object.values(profile.roles).map(role => role.module), scriptCount: plan.paths.length, startup: plan.startup ?? null });
    } catch (error) { errors.push(error); }
  }
  if (matches.length > 1) reason('adapter-profiles-ambiguous');
  if (!matches.length) throw errors.find(error => error.message !== 'adapter-modules-missing') ?? errors[0] ?? Error('adapter-modules-missing');
  return matches[0];
}
function requiredAssets(html, sources, cache) {
  const page = pageEntries(html), runtime = runtimeInfo(page, sources, cache);
  return [...new Set(CONTRACTS.profiles.flatMap(profile => startupPlan(profile, page, sources, cache, runtime).needed))];
}
export async function analyzeCompatibility({ resources, version }) {
  if (!path.isAbsolute(resources ?? '') || !validVersion(version)) throw new TypeError('invalid-arguments');
  let fingerprint;
  const checks = [], report = { schema: 1, state: 'incompatible', compatible: false, version,
    reason: 'analysis-unavailable', checks, fingerprint: null, adapter: ADAPTER };
  let reader;
  try {
    reader = await archiveReader(resources);
    checks.push({ name: 'archive', ok: true });
    const htmlBytes = await reader.read('webview/index.html', LIMITS.html), html = utf8.decode(htmlBytes);
    const { entries } = pageEntries(html);
    checks.push({ name: 'page-layout', ok: true, scripts: entries.length });
    fingerprint = createHash('sha256').update(ADAPTER).update(contractText).update(htmlBytes);
    const sources = new Map(), cache = new Map();
    for (const entry of entries) {
      const bytes = await reader.read('webview/' + entry, LIMITS.asset);
      fingerprint.update(entry).update(bytes);
      sources.set(entry, utf8.decode(bytes));
    }
    for (let stage = 0; stage < 3; stage++) {
      const requested = requiredAssets(html, sources, cache);
      if (!requested.length) break;
      if (stage === 2) reason('startup-depth-limit');
      for (const entry of requested) {
        const bytes = await reader.read('webview/' + entry, LIMITS.asset);
        fingerprint.update(entry).update(bytes); sources.set(entry, utf8.decode(bytes));
      }
    }
    report.fingerprint = fingerprint.digest('hex'); fingerprint = null;
    const contracts = inspectSources(html, sources, cache);
    checks.push({ name: 'adapter-contracts', ok: true, ...contracts });
    if (!await reader.unchanged()) reason('archive-changed');
    checks.push({ name: 'archive-stable', ok: true });
    return { ...report, staticProfile: contracts.profile, state: 'candidate', compatible: true, reason: 'static-contracts-match-live-check-required' };
  } catch (error) {
    if (fingerprint) report.fingerprint = fingerprint.digest('hex');
    const known = /^[a-z][a-z0-9-]+$/.test(error.message ?? '') && !error.code;
    report.reason = known ? error.message : 'analysis-unavailable';
    checks.push({ name: 'analysis', ok: false, reason: report.reason });
    return report;
  } finally { await reader?.close(); }
}
