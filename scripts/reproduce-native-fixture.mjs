// Diagnostic only. No Gateway launch, credentials, production paths or database.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { lstat, mkdir, mkdtemp, realpath, rm, rmdir, statfs, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { nativeInputs, verifyNativeInputs, writeNativeInputs } from '../test/support/native-fixture-inputs.mjs';

const [profile, mode, ...extra] = process.argv.slice(2);
if (!['small', 'catalog', 'scale'].includes(profile) || extra.length || (mode !== undefined && mode !== '--btrfs')) {
  throw new Error('Usage: node scripts/reproduce-native-fixture.mjs small|catalog|scale [--btrfs]');
}
const stop = new AbortController();
for (const event of ['SIGINT', 'SIGTERM']) process.on(event, () => stop.abort());
const { signal } = stop;
const elapsed = start => Math.round((performance.now() - start) * 1000) / 1000;
const layout = root => ({ vault: path.join(root, 'vault'), tempRoot: path.join(root, 'tmp') });
const btrfs = (...args) => execFileSync('btrfs', args, {
  encoding: 'utf8', timeout: 60_000, env: { PATH: process.env.PATH, LC_ALL: 'C' }
}).trim();

async function volume(dir, readonly, parent) {
  const st = await lstat(dir);
  assert.ok(st.isDirectory() && st.ino === 256 && st.uid === process.getuid());
  assert.equal(await realpath(dir), dir);
  assert.equal(btrfs('property', 'get', '-ts', dir, 'ro'), 'ro=' + readonly);
  // subvolume show can require privileged B-tree access. Check the root ID
  // on this private mount before use and again before any targeted deletion.
  const id = btrfs('inspect-internal', 'rootid', dir);
  assert.match(id, /^[1-9][0-9]+$/u);
  assert.ok(Number(id) >= 256);
  assert.notEqual(id, parent);
  return id;
}

function footprint(dir, inputs) {
  const row = btrfs('filesystem', 'du', '--raw', '-s', dir).split('\n').at(-1);
  const [, total, exclusive] = row.match(/^\s*(\d+)\s+(\d+)\s+/u) ?? [];
  assert.ok(total && exclusive, 'Expected Btrfs byte totals');
  // FIEMAP may omit inline or delayed allocations. Report exact logical
  // bytes too, and never infer a capacity saving from these point samples.
  const logicalBytes = inputs.notes.reduce((n, note) => n + Buffer.byteLength(note.text), Buffer.byteLength(inputs.exportBytes));
  return { logicalBytes, extentBytes: Number(total), exclusiveBytes: Number(exclusive) };
}

async function generate(dir, row) {
  const start = performance.now();
  const inputs = await nativeInputs(profile);
  row.generationMs = elapsed(start);
  const writing = performance.now();
  await writeNativeInputs(inputs, layout(dir), signal);
  row.writeMs = elapsed(writing);
  return inputs;
}

async function check(inputs, dir, row) {
  const start = performance.now();
  const verified = await verifyNativeInputs(inputs, layout(dir), signal);
  row.validationMs = elapsed(start);
  return verified;
}

async function fresh(root, report, index) {
  const dir = path.join(root, 'fresh');
  const row = {};
  const started = performance.now();
  await mkdir(dir);
  try {
    const inputs = await generate(dir, row);
    await check(inputs, dir, row);
    report.recipe ??= inputs.recipe;
    assert.deepEqual(inputs.recipe, report.recipe);
    if (mode && index === 0) report.freshSpace = footprint(dir, inputs);
  } finally {
    const cleanup = performance.now();
    await rm(dir, { recursive: true });
    row.cleanupMs = elapsed(cleanup);
  }
  row.totalMs = elapsed(started);
  report.fresh.push(row);
}

async function compare(root, report) {
  const base = path.join(root, 'template');
  const dir = path.join(root, 'working');
  const template = report.template = {};
  const started = performance.now();
  btrfs('subvolume', 'create', base);
  const id = await volume(base, false);
  let sealed = false;
  try {
    const inputs = await generate(base, template);
    assert.deepEqual(inputs.recipe, report.recipe);
    await check(inputs, base, template);
    const seal = performance.now();
    btrfs('property', 'set', '-ts', base, 'ro', 'true');
    sealed = true;
    assert.equal(await volume(base, true), id);
    template.sealMs = elapsed(seal);
    template.prepareMs = elapsed(started);
    report.clones = [];
    for (let index = 0; index < 6; index++) {
      if (index) await fresh(root, report, index);
      signal.throwIfAborted();
      const resetting = performance.now();
      assert.equal(await volume(base, true), id);
      btrfs('subvolume', 'snapshot', base, dir);
      const clone = await volume(dir, false, id);
      const row = { snapshotMs: elapsed(resetting) };
      try {
        const { folder, notes } = await check(inputs, dir, row);
        if (!index) {
          report.cloneSpace = footprint(dir, inputs);
          assert.equal(report.cloneSpace.logicalBytes, report.freshSpace.logicalBytes);
          // A cold, disposable probe. The five measured resets must all
          // recover the original Note and export from the unmodified base.
          await writeFile(path.join(folder, notes[0].path), 'Fictional edit.');
          await assert.rejects(verifyNativeInputs(inputs, layout(dir), signal), /Note bytes/);
        }
      } finally {
        const cleanup = performance.now();
        assert.equal(await volume(dir, false, id), clone);
        btrfs('subvolume', 'delete', dir);
        row.cleanupMs = elapsed(cleanup);
      }
      row.totalMs = elapsed(resetting);
      report.clones.push(row);
    }
    report.finalCheck = {};
    await check(inputs, base, report.finalCheck);
  } finally {
    const cleanup = performance.now();
    assert.equal(await volume(base, sealed), id);
    // An unprivileged owner must clear read-only on its own disposable
    // template before deletion. This is the terminal step after all resets.
    if (sealed) {
      btrfs('property', 'set', '-ts', base, 'ro', 'false');
      assert.equal(await volume(base, false), id);
    }
    btrfs('subvolume', 'delete', base);
    template.cleanupMs = elapsed(cleanup);
  }
  for (const [name, key] of [['fresh', 'freshResets'], ['clones', 'cloneResets']]) {
    const times = report[name].slice(1).map(row => row.totalMs);
    assert.equal(times.length, 5);
    report[key] = { meanMs: times.reduce((a, b) => a + b) / times.length, maxMs: Math.max(...times) };
  }
  const gain = report.freshResets.meanMs - report.cloneResets.meanMs;
  const fixed = template.prepareMs + report.finalCheck.validationMs + template.cleanupMs;
  report.breakEvenUses = gain > 0 ? Math.ceil(fixed / gain) : null;
}

const parent = await realpath(os.tmpdir());
if (mode) {
  assert.ok(process.platform === 'linux' && (await statfs(parent)).type === 0x9123683e, 'Btrfs TMPDIR required');
  assert.notEqual(process.getuid(), 0, 'Run the comparison as an unprivileged owner');
  btrfs('version');
}
const root = await mkdtemp(path.join(parent, 'native-fixture-'));
const report = { kind: 'fictional-inputs-only', fresh: [] };
let completed = false;
try {
  await fresh(root, report, 0);
  if (mode) await compare(root, report);
  signal.throwIfAborted();
  completed = true;
} finally {
  // Never recursively remove a parent of an unverified subvolume.
  await rmdir(root).catch(error => {
    if (error.code !== 'ENOTEMPTY') throw error;
    console.error('Retained an unverified Btrfs subvolume under the private fixture root.');
    process.exitCode = 1;
  });
  if (!completed || process.exitCode) {
    // Preserve completed observations without computing a passing result.
    console.error(JSON.stringify({ ...report, outcome: signal.aborted ? 'cancelled' : 'failed' }));
  }
}
if (!process.exitCode) console.log(JSON.stringify(report));
