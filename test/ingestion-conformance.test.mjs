import test from 'node:test';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chat, identity, mail } from './fixtures/ingestion/source.mjs';
import { corpus } from './fixtures/ingestion/generate.mjs';
import { openCommandCenterMetadataService } from '../src/metadata/service.mjs';
import { loadIntakeSourceAccount, recordIntakeSourcePlan, recordIntakeOutcome } from '../src/open-loops/intake-accounting.mjs';

const { mailbox, conversations, files } = corpus();

const observedAt = '2030-03-05T10:00:00.000Z';
function plan(item, zero = false) {
  const extraction = { schemaVersion: 1, proposedTopic: null, notePath: '', knowledgeMarkdown: '', obligations: [] };
  if (zero) extraction.noAction = { outcomeId: 'none', summary: 'No new action' };
  else Object.assign(extraction, {
    knowledgeOutcomeId: 'quote', notePath: 'Inbox/quote.md', knowledgeMarkdown: 'Fictional quote withdrawn.',
    obligations: [
      { obligationId: 'check', title: 'Review replacement quote', provenance: 'inferred' },
      { obligationId: 'reply', title: 'Choose a meeting time', provenance: 'explicit', classification: 'decision' }
    ]
  });
  return {
    ...identity(item), schemaVersion: 1, observedAt, checkpoint: 'selected', processorVersion: 'fixture-1',
    acceptedExtraction: extraction,
    outcomes: zero ? [{ outcomeId: 'none', kind: 'no-action' }] : [
      { outcomeId: 'quote', kind: 'information' }, { outcomeId: 'check', kind: 'obligation' },
      { outcomeId: 'reply', kind: 'decision' }
    ],
    enumeration: { scope: 'complete', scannedCount: 1, remainingCount: 0, failedReadCount: 0, scanCapReached: false }
  };
}

test('provider provenance is not a native Session or permission to publish', async t => {
  const stateDir = await mkdtemp(join(tmpdir(), 'paper-intake-'));
  let db = openCommandCenterMetadataService({ stateDir });
  t.after(async () => { db.close(); await rm(stateDir, { recursive: true, force: true }); });
  const preview = chat('paper', JSON.stringify(conversations[11]), files);
  assert.equal(preview.attachments[0].available, false);
  assert.throws(() => recordIntakeSourcePlan(db, plan(preview)), /authenticated authority/);
  assert.equal(loadIntakeSourceAccount(db, identity(preview)), null);
  const a = mail('first', mailbox[2]);
  const b = mail('second', mailbox[2]);
  assert.notDeepEqual(identity(a), identity(b));
  const read = () => [a, b].map(item => loadIntakeSourceAccount(db, identity(item)));
  const incomplete = plan(a);
  delete incomplete.acceptedExtraction;
  assert.throws(() => recordIntakeSourcePlan(db, incomplete), /acceptedExtraction/);
  db.close();
  db = openCommandCenterMetadataService({ stateDir });
  assert.deepEqual(read(), [null, null]);
  recordIntakeSourcePlan(db, plan(a));
  recordIntakeSourcePlan(db, plan(b, true));
  const admitted = read();
  assert.deepEqual(admitted.map(r => r.account.counts.accounted), [0, 0]);
  db.close();
  db = openCommandCenterMetadataService({ stateDir });
  assert.deepEqual(read(), admitted);
  for (const [item, outcomeId, kind, status] of [
    [a, 'reply', 'decision', 'unresolved-topic'], [b, 'none', 'no-action', 'no-action']
  ]) {
    recordIntakeOutcome(db, { schemaVersion: 1, ...identity(item), outcomeId, kind, status,
      summary: 'Fictional disposition', recordedAt: observedAt });
  }
  const before = read();
  recordIntakeSourcePlan(db, plan(a));
  recordIntakeSourcePlan(db, plan(b, true));
  assert.deepEqual(read(), before);
  assert.deepEqual(before.map(r => r.account.outcomes.map(o => o.status)),
    [['missing', 'missing', 'unresolved-topic'], ['no-action']]);
});

test('two mailbox accounts retain exact unresolved and no-action receipts after process death', {
  skip: process.platform !== 'linux' && 'SIGKILL recovery requires Linux'
}, async t => {
  const stateDir = await mkdtemp(join(tmpdir(), 'paper-outcomes-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const [a, b] = ['first', 'second'].map(account => mail(account, mailbox[2]));
  const plans = [plan(a), plan(b, true)];
  const outcomes = [
    { ...identity(a), outcomeId: 'reply', kind: 'decision', status: 'unresolved-topic', summary: 'Choose a meeting time' },
    { ...identity(b), outcomeId: 'none', kind: 'no-action', status: 'no-action', summary: 'No new action' }
  ].map(item => ({ schemaVersion: 1, ...item, recordedAt: observedAt }));

  // Stop after both outcome commits, without closing SQLite or carrying a live owner into replay.
  const service = new URL('../src/metadata/service.mjs', import.meta.url);
  const accounting = new URL('../src/open-loops/intake-accounting.mjs', import.meta.url);
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { readFileSync, writeFileSync } from 'node:fs';
    import { openCommandCenterMetadataService } from ${JSON.stringify(service.href)};
    import { recordIntakeSourcePlan, recordIntakeOutcome } from ${JSON.stringify(accounting.href)};
    const { stateDir, plans, outcomes } = JSON.parse(readFileSync(0, 'utf8'));
    const db = openCommandCenterMetadataService({ stateDir });
    for (const input of plans) recordIntakeSourcePlan(db, input);
    for (const input of outcomes) recordIntakeOutcome(db, input);
    writeFileSync(1, JSON.stringify(db.listOperations()));
    process.kill(process.pid, 'SIGKILL');
  `], { input: JSON.stringify({ stateDir, plans, outcomes }), encoding: 'utf8', timeout: 30_000 });
  assert.ifError(child.error);
  assert.equal(child.signal, 'SIGKILL', child.stderr);
  const before = JSON.parse(child.stdout);
  assert.equal(before.length, 4);

  const db = openCommandCenterMetadataService({ stateDir });
  try {
    assert.deepEqual(db.listOperations(), before);
    const read = () => [a, b].map(item => loadIntakeSourceAccount(db, identity(item)).account);
    const recovered = read();
    assert.deepEqual(recovered.map(account => [account.accounted, account.resolved]), [[false, false], [true, true]]);
    assert.deepEqual(recovered.map(account => account.outcomes.map(o => [o.outcomeId, o.status])), [
      [['quote', 'missing'], ['check', 'missing'], ['reply', 'unresolved-topic']], [['none', 'no-action']]
    ]);
    const later = '2030-03-06T10:00:00.000Z';
    const retries = [
      ...plans.map(input => recordIntakeSourcePlan(db, { ...input, observedAt: later })),
      ...outcomes.map(input => recordIntakeOutcome(db, { ...input, recordedAt: later }))
    ];
    for (const retry of retries) assert.equal(retry.disposition, 'duplicate');
    assert.deepEqual(retries.map(r => r.logicalOperationId).sort(), before.map(r => r.logicalOperationId).sort());
    assert.deepEqual(retries.slice(2).map(r => r.outcome), outcomes);
    for (const change of [{ summary: 'Different answer' }, identity(b)]) {
      assert.throws(() => recordIntakeOutcome(db, { ...outcomes[0], ...change }), { code: 'intent-mismatch' });
    }
    assert.deepEqual(read(), recovered);
    assert.deepEqual(db.listOperations(), before);
    assert.deepEqual(db.listOpenLoops(), []);
  } finally { db.close(); }
});
