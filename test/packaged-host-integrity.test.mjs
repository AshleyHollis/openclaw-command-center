import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { packagedHostDigest } from '../src/packaged-host-integrity.mjs';

async function runtime(t) {
  const parent = await mkdtemp(path.join(os.tmpdir(), 'packaged-host-'));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = path.join(parent, 'runtime');
  await mkdir(root);
  return root;
}

test('receipt v2 hashes ordinal depth-first paths, raw bytes and fresh contents on every pass', async t => {
  const root = await runtime(t);
  await mkdir(path.join(root, 'a'));
  const nested = path.join(root, 'a', 'entry');
  const bytes = Buffer.alloc(4 * 1024 * 1024 + 1, 0xff);
  await writeFile(nested, bytes);
  await writeFile(path.join(root, 'a.txt'), 'after subtree');
  await writeFile(path.join(root, 'Z'), '');
  const expected = (mode = '-') => 'sha256:' + createHash('sha256')
    .update(`f\0Z\0-\0\0f\0a/entry\0${mode}\0`).update(bytes)
    .update('\0f\0a.txt\0-\0after subtree\0').digest('hex');
  assert.equal(await packagedHostDigest(root), expected());
  bytes[bytes.length - 1] = 0;
  await writeFile(nested, bytes);
  assert.equal(await packagedHostDigest(root), expected());
  if (process.platform !== 'win32') {
    await chmod(nested, 0o755);
    assert.equal(await packagedHostDigest(root), expected('x'));
  }
});

test('receipt rejects control metadata even when added below an already verified directory', async t => {
  const root = await runtime(t);
  const dist = path.join(root, 'dist');
  await mkdir(dist);
  await packagedHostDigest(root);
  for (const name of ['.git', '.codex-ticket-ssd.json', '.bundle-digest']) {
    await writeFile(path.join(dist, name), '');
    await assert.rejects(packagedHostDigest(root), /source\/control metadata/);
    await rm(path.join(dist, name));
  }
});

test('root validation never follows a directory link or hides missing paths', async t => {
  const root = await runtime(t);
  const alias = path.join(root, '..', 'alias');
  await assert.rejects(packagedHostDigest(alias), { code: 'ENOENT' });
  await symlink(root, alias, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(packagedHostDigest(alias), /root must be a directory/);
});

test('receipt hashes a relative link but rejects absolute, escaping and redirected links', { skip: process.platform === 'win32' }, async t => {
  const root = await runtime(t);
  const link = path.join(root, 'alias');
  await writeFile(path.join(root, 'target'), 'data');
  await symlink('missing', link);
  await assert.rejects(packagedHostDigest(root), { code: 'ENOENT' });
  await rm(link);
  await symlink('./target', link);
  const expected = createHash('sha256').update('l\0alias\0./target\0f\0target\0-\0data\0').digest('hex');
  assert.equal(await packagedHostDigest(root), 'sha256:' + expected);
  for (const target of ['../outside', path.join(root, 'target')]) {
    await rm(link);
    await symlink(target, link);
    await assert.rejects(packagedHostDigest(root), /link escapes its root/);
  }
  await rm(link);
  await writeFile(path.join(root, '..', 'outside'), '');
  await symlink('../outside', path.join(root, 'redirect'));
  await symlink('redirect', link);
  await assert.rejects(packagedHostDigest(root), /link resolves outside its root/);
});

test('a flat package leaves the event loop available during inventory', async t => {
  const root = await runtime(t);
  for (let i = 0; i < 320; i++) await writeFile(path.join(root, String(i)), 'fixture');
  let ticks = 0;
  let timer;
  const tick = () => { ticks++; timer = setImmediate(tick); };
  timer = setImmediate(tick);
  try {
    await packagedHostDigest(root);
    assert.ok(ticks >= 2, 'multiple turns must be available before the scan finishes');
  } finally {
    clearImmediate(timer);
  }
});
