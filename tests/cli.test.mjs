import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createServer} from 'node:net';
import {createServer as createHttpServer} from 'node:http';
import {fileURLToPath} from 'node:url';

const cli = fileURLToPath(new URL('../bin/nextpromptlab.mjs', import.meta.url));

function run(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, ...args], {stdio: ['ignore', 'pipe', 'pipe']});
    let stdout = '', stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', value => { stdout += value; });
    child.stderr.on('data', value => { stderr += value; });
    child.once('error', reject);
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error('CLI test timed out'));
    }, 5000);
    child.once('exit', code => {
      clearTimeout(timer);
      resolve({code, stdout, stderr});
    });
  });
}

async function unusedPort() {
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const {port} = server.address();
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return port;
}

test('CLI rejects an incomplete launcher command', async () => {
  const result = await run([]);
  assert.equal(result.code, 1);
  assert.equal(result.stdout, '');
  assert.equal(JSON.parse(result.stderr).reason, 'usage');
});

test('CLI startup wait is bounded when Codex never opens the selected port', async () => {
  const port = await unusedPort();
  const result = await run(['--port', String(port), '--wait-ms', '20']);
  assert.equal(result.code, 1);
  assert.equal(result.stdout, '');
  const payload = JSON.parse(result.stderr);
  assert.equal(payload.reason, 'startup-timeout');
});

test('CLI identifies a reachable discovery endpoint which has no eligible renderer', async () => {
  let requests = 0;
  const server = createHttpServer((request, response) => {
    assert.equal(request.url, '/json/list');
    requests++;
    response.writeHead(200, {'content-type': 'application/json'});
    response.end('[]');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const result = await run(['--port', String(server.address().port), '--wait-ms', '400']);
    assert.equal(result.code, 1);
    assert.equal(result.stdout, '');
    const payload = JSON.parse(result.stderr);
    assert.equal(payload.reason, 'startup-timeout');
    assert.deepEqual(payload.details, {phase: 'discovery', lastReason: 'target-not-found'});
    assert.ok(requests > 0);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});
