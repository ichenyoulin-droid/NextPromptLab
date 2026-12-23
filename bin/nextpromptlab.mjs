#!/usr/bin/env node
import {
  attachLiveController, attachLiveControllerWhenReady, LiveControllerError, formatControllerError,
} from '../live-controller.mjs';

function parseArgs(argv) {
  if (argv.length < 2 || argv.length % 2 !== 0)
    throw new LiveControllerError('usage',
      'Usage: nextpromptlab --port <1-65535> [--wait-ms <1-120000>]');
  const parsed = {};
  for (let index = 0; index < argv.length; index += 2) {
    const [name, value] = argv.slice(index, index + 2);
    if (name === '--port' && parsed.port === undefined) parsed.port = value;
    else if (name === '--wait-ms' && parsed.waitMs === undefined) {
      if (!/^\d{1,6}$/.test(value)) throw new LiveControllerError('usage', 'Invalid --wait-ms value');
      parsed.waitMs = Number(value);
      if (!Number.isInteger(parsed.waitMs) || parsed.waitMs < 1 || parsed.waitMs > 120000)
        throw new LiveControllerError('usage', 'Invalid --wait-ms value');
    } else throw new LiveControllerError('usage', `Unknown or repeated option ${name}`);
  }
  if (parsed.port === undefined)
    throw new LiveControllerError('usage', 'Missing required --port option');
  return parsed;
}

let controller;

try {
  const {port, waitMs} = parseArgs(process.argv.slice(2));
  controller = waitMs
    ? await attachLiveControllerWhenReady({port, startupTimeoutMs: waitMs})
    : await attachLiveController({port});
  process.stdout.write(`${JSON.stringify(controller.status())}\n`);
  const signal = new Promise(resolve => {
    process.once('SIGINT', () => resolve('SIGINT'));
    process.once('SIGTERM', () => resolve('SIGTERM'));
  });
  const outcome = await Promise.race([
    signal.then(name => ({kind: 'signal', name})),
    controller.whenClosed().then(status => ({kind: 'closed', status})),
  ]);
  if (outcome.kind === 'signal') {
    await controller.dispose();
    process.stdout.write(`${JSON.stringify({...controller.status(), signal: outcome.name})}\n`);
  } else {
    process.stdout.write(`${JSON.stringify({...outcome.status, signal: 'CDP_DISCONNECTED'})}\n`);
  }
} catch (error) {
  const payload = formatControllerError(error);
  process.stderr.write(`${JSON.stringify(payload)}\n`);
  process.exitCode = 1;
}

