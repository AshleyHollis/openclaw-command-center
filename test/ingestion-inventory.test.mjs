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
import { identity } from './fixtures/ingestion/source.mjs';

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
