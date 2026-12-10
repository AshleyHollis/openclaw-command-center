import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { createServer as createSocketServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { fixtureEnvironment } from '../src/fixtures.mjs';

const guard = new URL('../src/isolated-child-guard.mjs', import.meta.url);

function runGuardedChild(manifestPath, script = `
      import dns from 'node:dns';
      const attempts = [
        async () => dns.promises.resolve4('example.invalid'),
        async () => new dns.Resolver().resolve4('example.invalid'),
        async () => fetch('https://example.invalid/'),
        async () => { new WebSocket('wss://example.invalid/'); }
      ];
      let rejected = 0;
      for (const attempt of attempts) {
        try { await attempt(); } catch { rejected += 1; }
      }
      if (rejected !== attempts.length) process.exitCode = 1;
      process.stdout.write(String(rejected));
    `, onOutput = () => {}, execArgv = []) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [...execArgv, '--import', guard.href, '--input-type=module', '--eval', script], {
      env: { PATH: process.env.PATH, [fixtureEnvironment]: manifestPath },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; onOutput(stdout); });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

test('guard covers promise DNS, WebSocket, and network-only transport surfaces', async () => {
  const source = await readFile(new URL('../src/isolated-child-guard.mjs', import.meta.url), 'utf8');
  assert.match(source, /dns\.promises/);
  assert.match(source, /globalThis\.WebSocket/);
  assert.doesNotMatch(source, /node:child_process|subprocess-/);
  assert.match(source, /syncBuiltinESMExports/);
});

test('guarded child permits an admitted loopback fetch through Node socket internals', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'command-center-child-guard-loopback-'));
  const trafficLog = path.join(root, 'traffic.jsonl');
  const manifestPath = path.join(root, 'fixture-manifest.json');
  const server = createServer((_request, response) => response.end('loopback-ok'));
  try {
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen({ host: '127.0.0.1', port: 0 }, resolve); });
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    await writeFile(manifestPath, `${JSON.stringify({ trafficLog })}\n`);
    const result = await runGuardedChild(manifestPath, `
      const response = await fetch('http://127.0.0.1:${address.port}/');
      process.stdout.write(await response.text());
    `);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stdout, 'loopback-ok');
    const entries = (await readFile(trafficLog, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
    assert.ok(entries.some((entry) => entry.source === 'fetch' && entry.destination === '127.0.0.1'));
    assert.ok(entries.some((entry) => entry.source === 'net' && entry.destination === '127.0.0.1'));
    assert.ok(entries.every((entry) => entry.permitted === true));
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await rm(root, { recursive: true, force: true });
  }
});

test('guarded sockets pin explicit localhost and ignore a caller-provided lookup', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'command-center-child-guard-localhost-'));
  const tempRoot = path.join(root, 'tmp');
  const linkedParent = path.join(tempRoot, 'linked-parent');
  const trafficLog = path.join(root, 'traffic.jsonl');
  const manifestPath = path.join(root, 'fixture-manifest.json');
  const server = createSocketServer((socket) => socket.end('localhost-ok'));
  try {
    await mkdir(tempRoot);
    await symlink(root, linkedParent, 'junction');
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen({ host: '127.0.0.1', port: 0 }, resolve); });
    const { port } = server.address();
    await writeFile(manifestPath, JSON.stringify({ trafficLog, tempRoot }));
    const result = await runGuardedChild(manifestPath, `
      import assert from 'node:assert/strict';
      import { connect, Socket } from 'node:net';
      const sockets = [
        connect(${port}, 'localhost'),
        new Socket().connect({ port: ${port}, host: 'localhost', lookup() { throw new Error('caller lookup must never run'); } })
      ];
      for (const socket of sockets) {
        let data = '';
        for await (const chunk of socket) data += chunk;
        assert.equal(data, 'localhost-ok');
      }
      assert.throws(() => connect({ port: ${port}, host: '192.0.2.1' }), /Prohibited/);
      assert.throws(() => connect({ port: ${port}, host: '[::1]' }), /Prohibited/);
      const outside = ${JSON.stringify(path.join(linkedParent, 'outside.sock'))};
      assert.throws(() => new Socket().connect({ path: outside, host: '127.0.0.1' }), /Prohibited/);
    `);
    assert.equal(result.code, 0, result.stderr);
    const entries = (await readFile(trafficLog, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
    assert.ok(entries.some((entry) => entry.source === 'net-socket' && entry.destination === 'localhost' && entry.permitted));
    assert.deepEqual(entries.filter(({ permitted }) => !permitted).map(({ destination }) => destination), [
      '192.0.2.1',
      '[::1]',
      path.join(linkedParent, 'outside.sock')
    ]);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await rm(root, { recursive: true, force: true });
  }
});

test('guarded child admits cold broker IPC and fences parent and endpoint symlinks', { skip: process.platform === 'win32', timeout: 10_000 }, async () => {
  // Keep the synthetic broker socket within the Linux Unix-socket pathname limit.
  const root = await mkdtemp('/tmp/cc-guard-');
  const tempRoot = path.join(root, 'tmp');
  const trafficLog = path.join(root, 'traffic.jsonl');
  const manifestPath = path.join(root, 'fixture.json');
  const brokerRoot = path.join(tempRoot, `oc-br-${'a'.repeat(32)}`);
  const broker = path.join(brokerRoot, 'resource.sock');
  const outside = path.join(root, 'outside.sock');
  const linkedParent = path.join(tempRoot, 'linked');
  const linkedSocket = path.join(tempRoot, 'linked-endpoint.sock');
  const server = createSocketServer((socket) => socket.end('broker-ok'));
  const outsideServer = createSocketServer((socket) => socket.end('outside'));
  try {
    await mkdir(tempRoot);
    await symlink(root, linkedParent);
    await symlink(outside, linkedSocket);
    await writeFile(manifestPath, JSON.stringify({ trafficLog, tempRoot }));
    await new Promise((resolve, reject) => { outsideServer.once('error', reject); outsideServer.listen(outside, resolve); });
    let brokerReady;
    const start = () => {
      // The child announces its attempt immediately before invoking connect.
      brokerReady ??= delay(100)
        .then(() => mkdir(brokerRoot))
        .then(() => new Promise((resolve, reject) => { server.once('error', reject); server.listen(broker, resolve); }))
        .then(() => undefined, (error) => error);
    };
    const result = await runGuardedChild(manifestPath, `
      import assert from 'node:assert/strict';
      import { connect } from 'node:net';
      const outside = ${JSON.stringify([outside, path.join(linkedParent, 'outside.sock'), linkedSocket])};
      for (const path of outside) assert.throws(() => connect({ path }), /Prohibited/);
      process.stdout.write('dialing');
      const path = ${JSON.stringify(broker)};
      for (;;) {
        try {
          let data = '';
          for await (const chunk of connect({ path })) data += chunk;
          assert.equal(data, 'broker-ok');
          break;
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      }
    `, start);
    const brokerError = await brokerReady;
    if (brokerError) throw brokerError;
    assert.equal(result.code, 0, result.stderr);
    const entries = (await readFile(trafficLog, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
    assert.deepEqual(entries.filter(({ permitted }) => !permitted).map(({ destination }) => destination), [
      outside, path.join(linkedParent, 'outside.sock'), linkedSocket
    ]);
    assert.ok(entries.some((entry) => entry.source === 'net-socket' && entry.destination === broker && entry.permitted));
  } finally {
    await Promise.all([server, outsideServer].map((listener) => new Promise((resolve) => listener.close(resolve))));
    await rm(root, { recursive: true, force: true });
  }
});

test('guarded child admits a broker directory created between filesystem checks', { skip: process.platform === 'win32' }, async () => {
  const root = await mkdtemp('/tmp/cc-guard-race-');
  const tempRoot = path.join(root, 'tmp');
  const trafficLog = path.join(root, 'traffic.jsonl');
  const manifestPath = path.join(root, 'fixture.json');
  const preloadPath = pathToFileURL(path.join(root, 'broker-race.mjs'));
  const brokerRoot = path.join(tempRoot, 'oc-br-' + 'a'.repeat(32));
  const socket = path.join(brokerRoot, 'resource.sock');
  try {
    await mkdir(tempRoot);
    await writeFile(manifestPath, JSON.stringify({ trafficLog, tempRoot }));
    await writeFile(preloadPath, `
      import fs from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      const realpath = fs.realpathSync;
      fs.realpathSync = function (target, ...args) {
        try { return realpath(target, ...args); }
        catch (error) {
          if (target === ${JSON.stringify(brokerRoot)} && error.code === 'ENOENT') fs.mkdirSync(target);
          throw error;
        }
      };
      syncBuiltinESMExports();
    `);
    const result = await runGuardedChild(manifestPath, `
      import assert from 'node:assert/strict';
      import { once } from 'node:events';
      import { connect } from 'node:net';
      const connection = connect({ path: ${JSON.stringify(socket)} });
      const [error] = await once(connection, 'error');
      assert.equal(error.code, 'ENOENT');
    `, undefined, ['--import', preloadPath.href]);
    assert.equal(result.code, 0, result.stderr);
    const traffic = (await readFile(trafficLog, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(traffic.map(({ destination, permitted }) => [destination, permitted]), [[socket, true], [socket, true]]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('guarded child records and blocks network egress before dispatch', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'command-center-child-guard-'));
  const trafficLog = path.join(root, 'traffic.jsonl');
  const manifestPath = path.join(root, 'fixture-manifest.json');
  try {
    await writeFile(manifestPath, `${JSON.stringify({ trafficLog })}\n`);
    const result = await runGuardedChild(manifestPath);
    assert.equal(result.code, 0, result.stderr);
    const entries = (await readFile(trafficLog, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
    assert.deepEqual(entries.map((entry) => entry.source), [
      'dns-promises-resolve4',
      'dns-resolver-resolve4',
      'fetch',
      'websocket'
    ]);
    assert.ok(entries.every((entry) => entry.permitted === false));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('guarded child does not require an IPC root for network-only isolation', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'command-center-child-guard-no-ipc-'));
  const trafficLog = path.join(root, 'traffic.jsonl');
  const manifestPath = path.join(root, 'fixture-manifest.json');
  try {
    await writeFile(manifestPath, `${JSON.stringify({ trafficLog })}\n`);
    const result = await runGuardedChild(manifestPath, `
      try { await fetch('https://example.invalid/'); } catch {}
      process.stdout.write('blocked');
    `);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stdout, 'blocked');
    const entries = (await readFile(trafficLog, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
    assert.equal(entries.some((entry) => entry.source === 'fetch' && entry.permitted === false), true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
