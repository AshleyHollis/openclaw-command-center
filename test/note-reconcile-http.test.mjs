import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, writeFile, readFile, stat, rm, rename, link } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { openCommandCenterMetadataService } from '../src/metadata/service.mjs';
import { createAuthoritativeSourceService } from '../src/sources/service.mjs';
import { createTopicPageActionsHandler } from '../src/topics/page-http.mjs';
import { enrollNoteFolderIdentity } from '../src/sources/note-folder-identity.mjs';
import { installHostFileAccessFixture } from './support/host-file-access-fixture.mjs';
import { assertFirstLiveTopicAction } from '../src/release-scope.mjs';
import { revisionForBytes } from '../src/sources/reference.mjs';
import { invokeBridgeMethod } from '../src/bridge/register.mjs';
import { readPoolLog, writePoolLogEntry } from '../src/native-ui/pool-log-format.mjs';

const releaseHostFileAccessFixture = installHostFileAccessFixture();
test.after(() => releaseHostFileAccessFixture());

// Actual SQLite, filesystem coordinator and TCP body/response seam. Authentication
// remains the host relay's boundary; this fixture does not claim host activation.
async function fixture(run, { original = 'original', poolLog = false } = {}) {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'note-reconcile-http-'));
  const root = path.join(stateDir, 'vault'); await mkdir(root); await writeFile(path.join(root, 'brief.md'), original);
  const metadata = openCommandCenterMetadataService({ stateDir, capabilities: { notes: true } });
  const topicId = randomUUID(); metadata.createTopic({ topicId, paraCategory: 'project', lifecycle: 'active' });
  metadata.createSourceReference({ version: 1, referenceId: 'folder:fixture', topicId, sourceSystem: 'obsidian', sourceKind: 'note_folder', externalSourceId: root });
  metadata.setSourceLocator({ referenceId: 'folder:fixture', locator: root, observedRevision: await enrollNoteFolderIdentity(root) });
  const service = createAuthoritativeSourceService({ metadata, root, capabilities: { notes: true },
    ...(poolLog ? { noteRecoveryEffects: false } : {}),
    fsSafeRootFactory: async (rootDir) => ({ rootDir, rootReal: rootDir, resolve: async (relative) => path.join(rootDir, relative) }) });
  const note = await service.notesRead({ topicId, path: 'brief.md' });
  service.topics = { get: (id) => metadata.getTopic(id) };
  const server = createServer(createTopicPageActionsHandler(service, poolLog ? {
    assertAction: assertFirstLiveTopicAction, createPoolLogAuthority: () => ({ assertCurrent() {} })
  } : undefined));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const input = { schemaVersion: 1, action: 'notes.edit', topicId, referenceId: note.sourceReference.referenceId, path: 'brief.md', contentBase64: Buffer.from('submitted').toString('base64'), expectedRevision: note.revision, expectedTopicRevision: metadata.getTopic(topicId).revision, logicalOperationId: randomUUID() };
  const post = async (body) => { const response = await fetch(`http://127.0.0.1:${server.address().port}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }); return { status: response.status, body: await response.json() }; };
  try { await run({ metadata, service, input, post, root, stateDir }); }
  finally { await new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }); for (const topic of service.topicServices.values()) topic.notes?.close(); metadata.close(); await rm(stateDir, { recursive: true, force: true }); }
}

test('the admitted Pool Log save preserves surrounding Markdown and reconciles one exact entry', { skip: process.platform !== 'linux' }, () => {
  const original = '# Fictional pool\n\n```pool-log\n```\n\nService details.\n';
  return fixture(async ({ input, post, root, service, metadata }) => {
    const entry = { id: randomUUID(), at: '2026-08-17T03:30:00.000Z', kind: 'check', additions: [] };
    const expected = writePoolLogEntry(original, entry);
    const command = { ...input, action: 'notes.pool-log.edit', poolLogEntryId: entry.id, contentBase64: Buffer.from(expected).toString('base64') };
    const target = path.join(root, input.path);
    assert.equal((await post(input)).status, 501);
    const changedProse = { ...command, contentBase64: Buffer.from(expected.replace('Service details.', 'Changed prose.')).toString('base64') };
    assert.equal((await post(changedProse)).status, 400);
    assert.equal(await readFile(target, 'utf8'), original);
    const result = await post(command);
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(result.body.status, 'applied');
    const before = await stat(target);
    const reconciled = await post({ ...command, action: 'notes.pool-log.edit.reconcile' });
    assert.equal(reconciled.status, 200);
    assert.equal(reconciled.body.result.revision, result.body.result.revision);
    assert.equal((await stat(target)).ino, before.ino);
    assert.deepEqual(readPoolLog(await readFile(target, 'utf8')).entries, [entry]);
    const correction = { ...entry, readings: 'Fictional corrected observation' };
    const current = await service.notesRead({ topicId: input.topicId, path: input.path });
    const update = { ...command, expectedRevision: current.revision, logicalOperationId: randomUUID(), contentBase64: Buffer.from(writePoolLogEntry(expected, correction)).toString('base64') };
    await writeFile(target, expected.replace('Service details.', 'New external detail.'));
    assert.equal((await post(update)).status, 409);
    assert.equal(metadata.getOperation(update.logicalOperationId), null);
    assert.match(await readFile(target, 'utf8'), /New external detail/u);
  }, { original, poolLog: true });
});

test('the compact native Pool Log command changes one entry and recovers the exact revision', { skip: process.platform !== 'linux' }, () => {
  const original = '# Fictional pool\n\n```pool-log\n```\n' + 'Fictional prose.\n'.repeat(60000);
  return fixture(async ({ input, service, root }) => {
    const entry = { id: randomUUID(), at: '2026-08-17T03:30:00.000Z', kind: 'treatment', additions: [{ product: 'Fictional product', amount: 1.25, unit: 'mL' }] };
    const expected = writePoolLogEntry(original, entry);
    const { action: _action, contentBase64: _content, ...fields } = input;
    const command = { ...fields, poolLogEntry: entry, contentRevision: revisionForBytes(Buffer.from(expected)) };
    const runtime = { assertCurrent() {} };
    const target = path.join(root, input.path);
    assert.ok(Buffer.byteLength(JSON.stringify(command)) < 1024);
    const method = 'command-center.v1.pool-log.edit';
    await assert.rejects(invokeBridgeMethod(service, method, { ...command, contentRevision: 'sha256:' + '0'.repeat(64) }, null, null, runtime),
      { code: 'invalid-request' });
    assert.equal(await readFile(target, 'utf8'), original);
    let checks = 0;
    const revoked = { assertCurrent() {
      checks++;
      if (checks >= 3) throw Object.assign(new Error('Fictional write authorization revoked'), { code: 'unauthenticated' });
    } };
    await assert.rejects(invokeBridgeMethod(service, method, command, null, null, revoked), { code: 'unauthenticated' });
    assert.equal(await readFile(target, 'utf8'), original);
    const result = await invokeBridgeMethod(service, method, command, null, null, runtime);
    assert.equal(result.revision, command.contentRevision);
    await assert.rejects(invokeBridgeMethod(service, method, { ...command, poolLogEntry: { ...entry, readings: 'Fictional different intent' } },
      null, null, runtime), { code: 'intent-mismatch' });
    assert.equal(await readFile(target, 'utf8'), expected);
    assert.deepEqual(await invokeBridgeMethod(service, method + '.reconcile', command, null, null, runtime),
      { ...result, action: 'notes.pool-log.edit.reconcile' });
    assert.ok((await stat(target)).nlink > 1);
    const source = new URL('https://fictional.example/plugin');
    for (const [key, value] of Object.entries({ plugin: 'command-center', id: 'topic', 'p.topicId': input.topicId,
      'p.poolLogSourceReferenceId': input.referenceId, 'p.poolLogEntryId': entry.id })) source.searchParams.set(key, value);
    const restock = { schemaVersion: 1, topicId: input.topicId, referenceId: input.referenceId, path: input.path,
      expectedRevision: result.revision, poolLogEntryId: entry.id, sourceUrl: source.href, logicalOperationId: entry.id };
    const requests = [];
    const cardId = randomUUID();
    const workboard = { ...runtime, canWrite: true, async nativeRequest(method, params, { assertCurrent }) {
      assertCurrent();
      requests.push(method);
      return { card: { id: cardId, sourceUrl: params.sourceUrl } };
    } };
    assert.deepEqual(await invokeBridgeMethod(service, 'command-center.v1.pool-log.restock', restock, null, null, workboard), { cardId });
    await link(target, path.join(path.dirname(root), 'foreign-alias.md'));
    await assert.rejects(invokeBridgeMethod(service, 'command-center.v1.pool-log.restock', restock, null, null, workboard), { code: 'unsafe-path' });
    assert.deepEqual(requests, ['workboard.cards.create']);
  }, { original, poolLog: true });
});

test('restock rechecks the exact treatment at native commit and replays one card', { skip: process.platform !== 'linux' }, () => {
  const entry = { id: randomUUID(), at: '2026-08-17T03:30:00.000Z', kind: 'treatment',
    additions: [{ product: 'Fictional product', amount: 1.25, unit: 'mL' }] };
  const original = writePoolLogEntry('# Fictional pool\n\n```pool-log\n```\n', entry);
  return fixture(async ({ input, service, root }) => {
    const source = new URL('https://fictional.example/plugin');
    for (const [key, value] of Object.entries({ plugin: 'command-center', id: 'topic',
      'p.topicId': input.topicId, 'p.poolLogSourceReferenceId': input.referenceId, 'p.poolLogEntryId': entry.id })) {
      source.searchParams.set(key, value);
    }
    const args = { schemaVersion: 1, topicId: input.topicId, referenceId: input.referenceId, path: input.path,
      expectedRevision: input.expectedRevision, poolLogEntryId: entry.id, sourceUrl: source.href, logicalOperationId: entry.id };
    const restock = runtime => invokeBridgeMethod(service, 'command-center.v1.pool-log.restock', args, null, null, runtime);
    const cards = new Map();
    let beforeCommit = async () => {};
    const runtime = { canWrite: true, assertCurrent() {}, async nativeRequest(method, params, { assertCurrent }) {
      assert.equal(method, 'workboard.cards.create');
      await beforeCommit();
      assertCurrent();
      if (!cards.has(params.idempotencyKey)) cards.set(params.idempotencyKey, { id: randomUUID(), sourceUrl: params.sourceUrl });
      return { card: cards.get(params.idempotencyKey) };
    } };
    const target = path.join(root, input.path);
    beforeCommit = () => writeFile(target, original.replace('Fictional pool', 'Edited pool'));
    await assert.rejects(restock(runtime), { code: 'conflict' });
    assert.equal(cards.size, 0);
    await writeFile(target, original);
    await writeFile(path.join(root, 'later.md'), 'Fictional sibling created before the next lease');
    beforeCommit = async () => {};
    const first = await restock(runtime);
    assert.deepEqual(await restock(runtime), first);
    assert.equal(cards.size, 1);
    const moved = root + '-old';
    beforeCommit = async () => {
      await rename(root, moved);
      await mkdir(root);
      await writeFile(target, original);
    };
    await assert.rejects(restock(runtime), { code: 'source-recovery' });
    assert.equal(cards.size, 1);
  }, { original, poolLog: true });
});

test('reconcile-only classifies an unsubmitted save without writing it', { skip: process.platform !== 'linux' }, () => fixture(async ({ input, post, root, metadata }) => {
  const before = await stat(path.join(root, input.path));
  const response = await post({ ...input, action: 'notes.edit.reconcile' });
  assert.equal(response.status, 200);
  assert.equal(response.body.status, 'not-applied');
  assert.equal(response.body.logicalOperationId, input.logicalOperationId);
  assert.equal(response.body.result.path, input.path);
  assert.equal(await readFile(path.join(root, input.path), 'utf8'), 'original');
  assert.equal((await stat(path.join(root, input.path))).ino, before.ino);
  assert.equal(metadata.getOperation(input.logicalOperationId), null);
}));

function creation(input) {
  return { schemaVersion: 1, action: 'notes.create', topicId: input.topicId, referenceId: 'folder:fixture', path: 'new.md', contentBase64: input.contentBase64, expectedTopicRevision: input.expectedTopicRevision, logicalOperationId: input.logicalOperationId };
}

test('create reconciliation without an owned witness stays unknown and never creates a Note', { skip: process.platform !== 'linux' }, () => fixture(async ({ input, post, root, metadata }) => {
  const command = { ...creation(input), action: 'notes.create.reconcile' };
  const response = await post(command);
  assert.equal(response.status, 422);
  assert.equal(response.body.code, 'unknown');
  assert.equal(response.body.message, 'The Note save outcome is still unknown.');
  await assert.rejects(stat(path.join(root, command.path)), { code: 'ENOENT' });
  assert.equal(metadata.getOperation(command.logicalOperationId), null);
}));

test('create reconciliation confirms the exact owned Note after a Topic revision change without recreating it', { skip: process.platform !== 'linux' }, () => fixture(async ({ input, post, root, metadata }) => {
  const command = creation(input);
  const created = await post(command); assert.equal(created.status, 200);
  const before = await stat(path.join(root, command.path));
  metadata.updateTopic({ topicId: input.topicId, paraCategory: 'archive' });
  const reconciled = await post({ ...command, action: 'notes.create.reconcile' });
  assert.equal(reconciled.status, 200);
  assert.equal(reconciled.body.status, 'applied');
  assert.equal(reconciled.body.result.referenceId, created.body.result.referenceId);
  assert.equal(reconciled.body.result.revision, created.body.result.revision);
  assert.equal((await stat(path.join(root, command.path))).ino, before.ino);
  assert.equal((await post({ ...command, logicalOperationId: randomUUID() })).status, 409);
  assert.notEqual((await post({ ...command, action: 'notes.create.reconcile', contentBase64: Buffer.from('different').toString('base64') })).status, 200);
  assert.equal(await readFile(path.join(root, command.path), 'utf8'), 'submitted');
}));

test('reconcile-only confirms the exact save after a Topic revision change without resaving', { skip: process.platform !== 'linux' }, () => fixture(async ({ input, post, root, metadata }) => {
  const applied = await post(input); assert.equal(applied.status, 200);
  const before = await stat(path.join(root, input.path));
  metadata.updateTopic({ topicId: input.topicId, paraCategory: 'archive' });
  const response = await post({ ...input, action: 'notes.edit.reconcile' });
  assert.equal(response.status, 200);
  assert.equal(response.body.status, 'applied');
  assert.equal(response.body.result.revision, applied.body.result.revision);
  assert.equal((await stat(path.join(root, input.path))).ino, before.ino);
  assert.equal(await readFile(path.join(root, input.path), 'utf8'), 'submitted');
  assert.equal((await post({ ...input, logicalOperationId: randomUUID() })).status, 409);
}));

test('reconcile-only rejects changed intent and never assigns a later edit to the old operation', { skip: process.platform !== 'linux' }, () => fixture(async ({ input, post, root }) => {
  assert.equal((await post(input)).status, 200);
  assert.notEqual((await post({ ...input, action: 'notes.edit.reconcile', contentBase64: Buffer.from('different').toString('base64') })).status, 200);
  await writeFile(path.join(root, input.path), 'later external edit');
  assert.equal((await post({ ...input, action: 'notes.edit.reconcile' })).status, 409);
  assert.equal(await readFile(path.join(root, input.path), 'utf8'), 'later external edit');
}));

test('reconciliation rechecks current Topic ownership and rejects extra fields without exposing content', { skip: process.platform !== 'linux' }, () => fixture(async ({ input, post, metadata }) => {
  assert.equal((await post(input)).status, 200);
  assert.equal((await post({ ...input, action: 'notes.edit.reconcile', listOperations: true })).status, 400);
  const foreignTopicId = randomUUID(); metadata.createTopic({ topicId: foreignTopicId, paraCategory: 'project', lifecycle: 'active' });
  const response = await post({ ...input, action: 'notes.edit.reconcile', topicId: foreignTopicId });
  assert.notEqual(response.status, 200);
  assert.doesNotMatch(JSON.stringify(response.body), /submitted|original/);
  assert.equal(metadata.getOperation(input.logicalOperationId).state, 'applied');
}));

test('an unknown reconciliation never reports that the save was not applied', { skip: process.platform !== 'linux' }, () => fixture(async ({ input, post, root }) => {
  await rm(path.join(root, input.path));
  const response = await post({ ...input, action: 'notes.edit.reconcile' });
  assert.equal(response.status, 422);
  assert.equal(response.body.code, 'unknown');
  assert.equal(response.body.message, 'The Note save outcome is still unknown.');
}));

for (const operation of ['edit', 'create']) test(`reconcile-only finishes an inode-proven ${operation} after actual process death before either completion receipt`, { skip: process.platform !== 'linux', timeout: 30000 }, () => fixture(async ({ input, post, root, stateDir, metadata }) => {
  const command = operation === 'create' ? creation(input) : input;
  const childInput = { schemaVersion: 1, topicId: command.topicId, referenceId: command.referenceId, path: command.path, text: 'submitted', ...(operation === 'edit' ? { expectedRevision: command.expectedRevision } : {}), logicalOperationId: command.logicalOperationId };
  const source = `
    import { openCommandCenterMetadataService } from './src/metadata/service.mjs';
    import { createAuthoritativeSourceService } from './src/sources/service.mjs';
    import { installHostFileAccessFixture } from './test/support/host-file-access-fixture.mjs';
    import path from 'node:path';
    const [stateDir, root, inputJson, operation] = process.argv.slice(1);
    installHostFileAccessFixture();
    const metadata = openCommandCenterMetadataService({ stateDir, capabilities: { notes: true } });
    const service = createAuthoritativeSourceService({ metadata, root, capabilities: { notes: true },
      fsSafeRootFactory: async (rootDir) => ({ rootDir, rootReal: rootDir, resolve: async (relative) => path.join(rootDir, relative) }),
      afterAtomicPublish: () => process.kill(process.pid, 'SIGKILL') });
    await service[operation === 'create' ? 'notesCreate' : 'notesEdit'](JSON.parse(inputJson));
    throw new Error('Process did not reach the publication boundary');`;
  const child = spawn(process.execPath, ['--import', './test/fixtures/note-runtime-loader.mjs', '--input-type=module', '-e', source, stateDir, root, JSON.stringify(childInput), operation], { cwd: new URL('..', import.meta.url), stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = ''; child.stderr.on('data', (chunk) => { stderr += chunk; });
  const exit = await new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', (code, signal) => resolve({ code, signal })); });
  assert.equal(exit.signal, 'SIGKILL', stderr);
  assert.equal(metadata.getOperation(input.logicalOperationId).state, 'pending');
  assert.equal(metadata.getTopicOperation(`notes.fs:${input.logicalOperationId}`).state, 'pending');
  const published = await stat(path.join(root, command.path));
  const productionRecovery = operation === 'edit' ? createAuthoritativeSourceService({ metadata, root,
    capabilities: { notes: true }, noteRecoveryEffects: false,
    fsSafeRootFactory: async rootDir => ({ rootDir, rootReal: rootDir, resolve: async relative => path.join(rootDir, relative) }) }) : null;
  if (productionRecovery) {
    await assert.rejects(() => productionRecovery.notesEditReconcile({ ...childInput, text: 'changed intent' }),
      error => error.code === 'intent-mismatch');
    assert.equal(metadata.getTopicOperation(`notes.fs:${input.logicalOperationId}`).state, 'pending');
    assert.equal((await stat(path.join(root, command.path))).ino, published.ino);
  }
  const recovered = productionRecovery
    ? await productionRecovery.notesEditReconcile(childInput)
    : (await post({ ...command, action: `${command.action}.reconcile` })).body;
  assert.equal(recovered.status, 'applied');
  for (const topic of productionRecovery?.topicServices.values() ?? []) topic.notes?.close();
  assert.equal((await stat(path.join(root, command.path))).ino, published.ino);
  if (operation === 'create') assert.notEqual(recovered.result.referenceId, command.referenceId);
  assert.equal(metadata.getOperation(input.logicalOperationId).state, 'applied');
  assert.equal(metadata.getTopicOperation(`notes.fs:${input.logicalOperationId}`).state, 'applied');
  assert.equal(await readFile(path.join(root, command.path), 'utf8'), 'submitted');
}));
