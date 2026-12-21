import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { RELEASE_FIXTURE_COUNTS } from '../src/performance-baseline.mjs';
import { prepareNativeLegacyBootstrap } from './support/first-live-native-bootstrap.mjs';
import { nativeInputs, verifyNativeInputs, writeNativeInputs } from './support/native-fixture-inputs.mjs';

const signal = new AbortController().signal;

async function fresh(t) {
  const root = await mkdtemp(path.join(await realpath(os.tmpdir()), 'native-inputs-'));
  t.after(() => rm(root, { recursive: true }));
  return { vault: path.join(root, 'vault'), tempRoot: path.join(root, 'tmp') };
}

test('native release inputs match the original full corpus and migration owner', async t => {
  const paths = await fresh(t);
  await mkdir(paths.tempRoot);
  const configPath = path.join(paths.tempRoot, 'fixture-config.json');
  await writeFile(configPath, JSON.stringify({ plugins: { entries: { 'command-center': { config: {} } } } }));
  const bootstrap = await prepareNativeLegacyBootstrap({
    world: { paths, tempRoot: paths.tempRoot, manifest: { configPath } }, signal, scale: true
  });
  const { recipe, prepared, exportPath, folder, topicId } = bootstrap;
  assert.equal(recipe.schemaVersion, 1);
  assert.equal(recipe.seed, '2026-08-20');
  assert.equal(recipe.contentDigest, 'sha256:37bf02f31008167131f3a37bb2f169a82a0bd665b07dc9d0762e9fa4b4402748');
  assert.deepEqual(recipe.expected, RELEASE_FIXTURE_COUNTS);
  assert.equal(bootstrap.scaleNotes.length + 1, 5_000);
  assert.equal(Buffer.byteLength(bootstrap.noteText), 8_388_609);
  assert.equal(prepared.occurrenceCount, 5_000);
  const [channel] = prepared.migrationExport.channels;
  assert.equal(channel.messages.at(-1).messageId, 'fictional-scale-message-04999');
  assert.equal(channel.messages.at(-1).timestamp, '2026-08-20T01:23:19.000Z');
  const config = JSON.parse(await readFile(configPath, 'utf8'));
  assert.deepEqual(config.plugins.entries['command-center'].config.legacyDiscordMigration, {
    schemaVersion: 1, exportPath,
    channels: [{ channelId: channel.channelId, topicId, paraCategory: 'project', noteFolderPath: folder }]
  });
});

test('catalog reproduces three distinct nested Plans and two immutable occurrences', async t => {
  const inputs = await nativeInputs('catalog');
  const paths = await fresh(t);
  await writeNativeInputs(inputs, paths, signal);
  const { notes } = await verifyNativeInputs(inputs, paths, signal);
  assert.equal(notes.length, 120);
  assert.equal(inputs.recipe.expected.conversationMessages, 2);
  assert.deepEqual(notes.filter(note => note.path.endsWith('/Plan.md')).map(n => n.path), [
    'Z Projects/Beta/Planning/Plan.md', 'Z Reference/Archive/2026/Plan.md', 'Z Projects/Alpha/Planning/Plan.md'
  ]);
});

test('edited, interrupted or stale inputs cannot be accepted or reused', async t => {
  const inputs = await nativeInputs('small');
  const first = await fresh(t);
  await writeNativeInputs(inputs, first, signal);
  const { folder, notes, exportPath } = await verifyNativeInputs(inputs, first, signal);
  const file = path.join(folder, notes[0].path);
  await writeFile(file, 'changed');
  await assert.rejects(verifyNativeInputs(inputs, first, signal), /Note bytes/);
  await assert.rejects(writeNativeInputs(inputs, first, signal), { code: 'EEXIST' });
  await writeFile(file, notes[0].text);
  await writeFile(path.join(folder, 'Extra.md'), 'unexpected');
  await assert.rejects(verifyNativeInputs(inputs, first, signal), /inventory/);
  await rm(path.join(folder, 'Extra.md'));
  await writeFile(exportPath, '{}');
  await assert.rejects(verifyNativeInputs(inputs, first, signal), /export bytes/);
  const cancelled = await fresh(t);
  await assert.rejects(writeNativeInputs(inputs, cancelled, AbortSignal.abort()), { name: 'AbortError' });
  const next = await fresh(t);
  await writeNativeInputs(inputs, next, signal);
  const checked = await verifyNativeInputs(await nativeInputs('small'), next, signal);
  assert.notDeepEqual(checked.notes[0].identity, notes[0].identity);
  for (const change of [{ schemaVersion: 2 }, { seed: 'changed' }, { contentDigest: 'sha256:' + '0'.repeat(64) }]) {
    const stale = { ...inputs, recipe: { ...inputs.recipe, ...change } };
    await assert.rejects(verifyNativeInputs(stale, next, signal), /recipe/);
  }
  await assert.rejects(nativeInputs('missing'), /profile/);
});

test('standalone reproduction only accepts fictional profiles and retires its temporary files', async t => {
  const { tempRoot } = await fresh(t);
  await mkdir(tempRoot);
  const run = (...args) => spawnSync(process.execPath, [
    fileURLToPath(new URL('../scripts/reproduce-native-fixture.mjs', import.meta.url)), ...args
  ], { timeout: 20_000, encoding: 'utf8', env: { ...process.env, TEMP: tempRoot, TMP: tempRoot, TMPDIR: tempRoot } });
  const result = run('small');
  assert.equal(result.status, 0, result.stderr);
  const { recipe, fresh: [cold] } = JSON.parse(result.stdout);
  assert.deepEqual(recipe, (await nativeInputs('small')).recipe);
  for (const key of ['generationMs', 'writeMs', 'validationMs', 'cleanupMs', 'totalMs']) {
    assert.ok(Number.isFinite(cold[key]) && cold[key] >= 0);
  }
  for (const args of [['unknown'], ['small', '--input'], ['small', '--btrfs', tempRoot]]) {
    const bad = run(...args);
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /Usage/);
  }
  assert.deepEqual(await readdir(tempRoot), []);
});
