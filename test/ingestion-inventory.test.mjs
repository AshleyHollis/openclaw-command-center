import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openCommandCenterMetadataService } from '../src/metadata/service.mjs';
import { loadIntakeSourceAccount } from '../src/open-loops/intake-accounting.mjs';
import { corpus } from './fixtures/ingestion/generate.mjs';
import { observe } from './fixtures/ingestion/pilot.mjs';
import { chat, identity } from './fixtures/ingestion/source.mjs';

// This document is a generated index entry, not a source body, a grant or an accepted extraction.
function indexEntry(row) {
  const { sourceExternalId: resourceId, sourceVersion: version } = identity(row);
  const time = '2030-03-05T10:00:00.000Z';
  const content = JSON.stringify([row.provider, resourceId, version, row.sourceHash ?? null, row.attachments]);
  return {
    schemaVersion: 1, logicalOperationId: `fictional-index:${resourceId}:${version}`,
    authorization: {
      sourceSystem: 'fictional-index', sourceKind: 'document', resourceId, scopeId: 'selected-inventory'
    },
    baselineThrough: time, checkpoint: null, window: { cursor: '0', nextCursor: '1', hasMore: false },
    selections: [{ version, occurredAt: time, observedAt: time, availability: 'available', content }]
  };
}

const byId = (a, b) => a.observationId.localeCompare(b.observationId);

// Test-only selection and permission checks, not an export reader or a production grant.
async function checkPendingReread(db) {
  // No observation ID, batch or receipt from the interrupted process.
  const selection = { provider: 'chatgpt', account: 'paper', collection: 'snapshot', original: 'paper-7-0' };
  const matches = db.listOpenLoopObservations().filter(({ source, facts }) =>
    source.system === 'fictional-index' && source.kind === 'document' &&
    facts.authorization.scopeId === 'selected-inventory' &&
    source.externalId === identity({ ...selection, revision: source.version }).sourceExternalId);
  assert.equal(matches.length, 1);
  const [pending] = matches;
  const expected = identity({ ...selection, revision: pending.source.version });
  const permitted = new Set();
  const checkPermission = () => {
    if (!permitted.has(expected.sourceExternalId)) throw new Error('Fictional read denied');
  };
  async function resume(read) {
    checkPermission();
    const row = await read();
    checkPermission();
    const actual = identity(row);
    if (actual.sourceExternalId !== expected.sourceExternalId) throw new Error('Different source scope');
    if (actual.sourceVersion !== expected.sourceVersion) throw new Error('Stale revision');
    const retry = db.ingestSelectedSourceBatch(indexEntry(row));
    assert.equal(retry.disposition, 'duplicate');
    assert.deepEqual(retry.results[0].observation, pending);
    return row.lineage.path.at(-1);
  }

  let reads = 0;
  function read({ account = 'paper', edit = false, indent = 0 } = {}) {
    reads++;
    const { conversations, files } = corpus('pilot', 7, 1);
    const row = conversations.find(item => item.id === selection.original);
    if (edit) row.mapping[row.current_node].message.content.parts[0] = 'An edited fictional message.';
    return chat(account, JSON.stringify(row, null, indent), files);
  }
  await assert.rejects(resume(read), /Fictional read denied/u);
  assert.equal(reads, 0);
  permitted.add(expected.sourceExternalId);
  const release = Promise.withResolvers();
  const inFlight = resume(async () => {
    const row = read();
    await release.promise;
    return row;
  });
  assert.equal(reads, 1);
  permitted.clear();
  release.resolve();
  await assert.rejects(inFlight, /Fictional read denied/u);
  permitted.add(expected.sourceExternalId);
  // Even the other account's genuine receipt for the same bytes cannot stand in.
  await assert.rejects(resume(() => read({ account: 'second' })), /Different source scope/u);
  await assert.rejects(resume(() => read({ edit: true })), /Stale revision/u);
  // Reformatting preserves the revision but changes the indexed hash of the supplied bytes.
  await assert.rejects(resume(() => read({ indent: 2 })), { code: 'open-loop-observation-conflict' });
  assert.equal(await resume(read), 'paper-7-0-m2');
}

test('interrupted inventory retains exact fictional observations, not accepted source plans', async t => {
  const stateDir = await mkdtemp(join(tmpdir(), 'fictional-index-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const previous = observe(corpus('pilot', 7, 1));
  const rows = [...previous, { ...previous[0], account: 'second' }];
  const batches = rows.map(indexEntry);
  const service = new URL('../src/metadata/service.mjs', import.meta.url);
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { openCommandCenterMetadataService } from ${JSON.stringify(service.href)};
    import { readFileSync, writeSync } from 'node:fs';
    const { stateDir, batches } = JSON.parse(readFileSync(0, 'utf8'));
    const db = openCommandCenterMetadataService({ stateDir });
    for (const batch of batches) {
      const { results: [receipt] } = db.ingestSelectedSourceBatch(batch);
      if (receipt.disposition !== 'inserted') throw new Error('Index entry not inserted');
      writeSync(1, JSON.stringify(receipt.observation) + '\\n');
    }
    process.kill(process.pid, 'SIGKILL');
  `], { input: JSON.stringify({ stateDir, batches }), encoding: 'utf8', timeout: 30000 });
  assert.ifError(child.error);
  assert.equal(child.signal, 'SIGKILL', child.stderr);
  const before = child.stdout.trim().split('\n').map(line => JSON.parse(line)).sort(byId);
  assert.equal(before.length, 29);
  const db = openCommandCenterMetadataService({ stateDir });
  try {
    const inventory = () => db.listOpenLoopObservations().toSorted(byId);
    assert.deepEqual(inventory(), before);
    await t.test('only fresh permission and exact scoped evidence allow a fictional reread', async () => {
      await checkPendingReread(db);
      assert.deepEqual(inventory(), before);
      assert.deepEqual(db.listOperations(), []);
      assert.deepEqual(db.listOpenLoops(), []);
    });
    assert.deepEqual(before.map(item => item.source.externalId).sort(),
      rows.map(row => identity(row).sourceExternalId).sort());
    for (const batch of batches) {
      const { authorization, selections: [entry] } = batch;
      const receipt = before.find(item => item.source.externalId === authorization.resourceId);
      assert.equal(receipt.source.version, entry.version);
      assert.deepEqual(receipt.facts, {
        authorization, availability: 'available', interpretation: { kind: 'informational' },
        contentDigest: 'sha256:' + createHash('sha256').update(JSON.stringify(entry.content)).digest('hex')
      });
      assert.equal(db.ingestSelectedSourceBatch(batch).disposition, 'duplicate');
    }
    const changed = corpus('pilot', 7, 1);
    changed.files['a.txt'] = 'a different fictional file';
    const altered = observe(changed).find(row => row.original === 'paper-7-12');
    const original = previous.find(row => row.original === altered.original);
    assert.deepEqual(identity(altered), identity(original));
    assert.notDeepEqual(altered.attachments, original.attachments);
    assert.throws(() => db.ingestSelectedSourceBatch(indexEntry(altered)), { code: 'open-loop-observation-conflict' });
    assert.deepEqual(inventory(), before);
    const next = observe(corpus('pilot', 7, 2));
    const applied = [];
    for (const row of next) {
      const { disposition } = db.ingestSelectedSourceBatch(indexEntry(row));
      if (disposition === 'applied') applied.push(row.original);
      else assert.equal(disposition, 'duplicate');
    }
    assert.equal(next.length, 28);
    assert.deepEqual(applied.sort(), ['paper-7-25', 'paper-7-3']);
    assert.equal(inventory().length, 31);
    for (const item of before) assert.deepEqual(db.getOpenLoopObservation(item.observationId), item);
    for (const row of [...rows, ...next]) assert.equal(loadIntakeSourceAccount(db, identity(row)), null);
    assert.deepEqual(db.listOpenLoops(), []);
  } finally { db.close(); }
});
