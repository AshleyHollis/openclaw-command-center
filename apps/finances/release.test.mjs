import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { current, publish, select, serve } from './release.mjs';

function fixture(t) {
  const root = mkdtempSync(join(import.meta.dirname, '.release-test-'));
  const store = join(root, 'store');
  let server;
  t.after(async () => {
    if (server) {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
    rmSync(root, { recursive: true, force: true });
  });
  function dist(version, observed = false) {
    const dir = join(root, version);
    const assets = join(dir, 'assets');
    mkdirSync(assets, { recursive: true });
    const script = 'index-Vite_0-' + version + '.js';
    const html = '<!doctype html><script type="module" crossorigin src="/assets/' + script + '"></script>' +
      '<link rel="stylesheet" crossorigin href="/assets/index-abc00001.css">' +
      (observed ? '<script src="/assets/observer-test0001.js"></script>' : '');
    writeFileSync(join(dir, 'index.html'), html);
    writeFileSync(join(assets, script), 'const version = "' + version + '";');
    writeFileSync(join(assets, 'index-abc00001.css'), 'main { color: teal }');
    if (observed) writeFileSync(join(assets, 'observer-test0001.js'), 'const observer = true;');
    return { dir, assets, script, html };
  }
  async function start() {
    server = await serve(store, 0);
    assert.equal(server.address().address, '127.0.0.1');
    return (path, options) => fetch('http://127.0.0.1:' + server.address().port + path, options);
  }
  return { store, dist, start };
}

test('switches and rolls back without stopping the server or losing older assets', async t => {
  const { store, dist, start } = fixture(t);
  const a = dist('A'), b = dist('B', true);
  const first = publish(a.dir, store);
  assert.match(first, /^[a-f0-9]{64}$/);
  assert.equal(publish(a.dir, store), first);
  assert.throws(() => current(store));
  assert.equal(select(store, first), first);
  const get = await start();
  const entry = await get('/?ignored=1');
  assert.equal(await entry.text(), a.html);
  assert.equal(entry.headers.get('cache-control'), 'no-cache');
  assert.match(entry.headers.get('content-security-policy'), /default-src 'none'; script-src 'self';/);
  const headers = { 'If-None-Match': entry.headers.get('etag') };
  assert.equal((await get('/', { headers })).status, 304);
  const oldScript = '/assets/' + a.script;
  const old = await get(oldScript);
  assert.match(old.headers.get('cache-control'), /immutable/);
  assert.match(await old.text(), /"A"/);
  const second = publish(b.dir, store);
  assert.equal(current(store), first);
  select(store, second);
  const changed = await get('/', { headers });
  assert.equal(changed.status, 200);
  assert.equal(await changed.text(), b.html);
  assert.equal((await get(oldScript, { headers: { 'If-None-Match': old.headers.get('etag') } })).status, 304);
  assert.match(await (await get('/assets/observer-test0001.js')).text(), /observer/);
  const css = await get('/assets/index-abc00001.css', { method: 'HEAD' });
  assert.equal(css.status, 200);
  assert.match(css.headers.get('content-type'), /^text\/css/);
  assert.equal(await css.text(), '');
  // A separate CLI process selects A while this process can keep serving requests.
  const swap = promisify(execFile)(process.execPath,
    [join(import.meta.dirname, 'release.mjs'), 'select', store, first],
    { windowsHide: true, timeout: 10000 });
  const reads = async () => {
    for (let i = 0; i < 16; i++) {
      const body = await (await get('/')).text();
      assert.ok(body === a.html || body === b.html);
    }
  };
  const [result] = await Promise.all([swap, reads()]);
  assert.equal(result.stdout.trim(), first);
  assert.equal(current(store), first);
  assert.equal((await get('/', { headers })).status, 304);
  assert.match(await (await get('/assets/' + b.script)).text(), /"B"/);
  for (const path of ['/index.html', '/current', '/api', '/assets/unknown.js', '/assets/..%2fcurrent', '/assets/index-unknown.css']) {
    assert.equal((await get(path)).status, 404);
  }
  assert.equal((await get('/', { method: 'POST' })).status, 405);
});

test('invalid input and cache collisions leave the prior release selected', t => {
  const { store, dist } = fixture(t);
  const a = dist('A'), b = dist('B');
  const first = select(store, publish(a.dir, store));
  for (const id of ['../current', first.toUpperCase(), '0'.repeat(64), '']) assert.throws(() => select(store, id));
  writeFileSync(join(b.dir, 'extra'), 'extra');
  assert.throws(() => publish(b.dir, store));
  unlinkSync(join(b.dir, 'extra'));
  writeFileSync(join(b.dir, 'index.html'), b.html.replace('/assets/', 'https://example.invalid/assets/'));
  assert.throws(() => publish(b.dir, store));
  writeFileSync(join(b.dir, 'index.html'), b.html.replace(b.script, 'index-missing.js'));
  assert.throws(() => publish(b.dir, store), /Entry and assets/);
  writeFileSync(join(b.dir, 'index.html'), b.html);
  writeFileSync(join(b.assets, 'index-extra.js'), 'extra');
  assert.throws(() => publish(b.dir, store));
  unlinkSync(join(b.assets, 'index-extra.js'));
  writeFileSync(join(b.assets, 'index-abc00001.css'), 'main { color: red }');
  assert.throws(() => publish(b.dir, store), /collision/);
  unlinkSync(join(b.assets, b.script));
  assert.throws(() => publish(b.dir, store));
  assert.equal(current(store), first);
});

test('rechecks staged bytes before selection and even before a conditional response', async t => {
  const { store, dist, start } = fixture(t);
  const a = dist('A'), b = dist('B');
  const first = select(store, publish(a.dir, store));
  const second = publish(b.dir, store);
  const get = await start();
  const etag = (await get('/', { method: 'HEAD' })).headers.get('etag');
  writeFileSync(join(store, second, 'index.html'), b.html + 'changed');
  assert.throws(() => select(store, second));
  assert.equal(current(store), first);
  assert.equal(await (await get('/')).text(), a.html);
  writeFileSync(join(store, first, 'assets', a.script), 'changed');
  assert.throws(() => current(store));
  await assert.rejects(serve(store, 0));
  assert.equal((await get('/', { headers: { 'If-None-Match': etag } })).status, 500);
  assert.equal((await get('/assets/' + a.script)).status, 500);
});

test('refuses directory links even when their contents would pass integrity checks', t => {
  const { store, dist } = fixture(t);
  const a = dist('A');
  const first = select(store, publish(a.dir, store));
  const real = join(store, 'original-assets');
  renameSync(a.assets, real);
  symlinkSync(real, a.assets, 'junction');
  assert.throws(() => publish(a.dir, store));
  const published = join(store, first, 'assets');
  renameSync(published, join(store, 'published-assets'));
  symlinkSync(real, published, 'junction');
  assert.throws(() => select(store, first));
});

test('CLI prints only the release ID and refuses invalid commands', t => {
  const { store, dist } = fixture(t);
  const cli = (...args) => execFileSync(process.execPath, [join(import.meta.dirname, 'release.mjs'), ...args],
    { encoding: 'utf8', windowsHide: true, stdio: 'pipe' }).trim();
  const a = dist('A');
  const expected = cli('identify', a.dir);
  const id = cli('publish', a.dir, store);
  assert.equal(id, expected);
  assert.match(id, /^[a-f0-9]{64}$/);
  assert.equal(cli('select', store, id), id);
  assert.equal(cli('current', store), id);
  assert.throws(() => cli('select', store, '../bad'), e => e.status === 1 && !e.stderr.includes('../bad'));
});
