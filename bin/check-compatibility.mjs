#!/usr/bin/env node
import path from 'node:path';
import { ADAPTER, analyzeCompatibility, validVersion } from '../compatibility.mjs';

const args = process.argv.slice(2), options = {};
let valid = args.length === 4;
for (let index = 0; index < args.length; index += 2) {
  const key = args[index];
  if (!['--resources', '--version'].includes(key) || Object.hasOwn(options, key)) { valid = false; break; }
  options[key] = args[index + 1];
}
if (!valid || !path.isAbsolute(options['--resources'] ?? '') || !validVersion(options['--version'])) {
  console.log(JSON.stringify({ schema: 1, state: 'incompatible', compatible: false, version: options['--version'] ?? null,
    reason: 'invalid-arguments', checks: [], fingerprint: null, adapter: ADAPTER }));
  process.exitCode = 64;
} else {
  const report = await analyzeCompatibility({ resources: options['--resources'], version: options['--version'] });
  console.log(JSON.stringify(report));
  process.exitCode = report.compatible ? 0 : 21;
}
