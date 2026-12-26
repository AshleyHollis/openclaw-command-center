import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { corpus } from './fixtures/ingestion/generate.mjs';
import { openCommandCenterMetadataService } from '../src/metadata/service.mjs';
import { loadIntakeSourceAccount, recordIntakeSourcePlan, recordIntakeOutcome } from '../src/open-loops/intake-accounting.mjs';

const { mailbox, conversations } = corpus();
const mail = (account, row) => ({
  provider: 'mail', account, collection: 'inbox', grantScope: 'read-selected-mail',
  original: row.id, revision: '1', actor: row.from, time: row.sent, precision: 'second',
  lineage: { thread: row.thread }, attachments: [], coverage: 'selected-message'
});
const chat = row => {
  const message = row.mapping[row.current_node].message;
  return {
    provider: 'chatgpt', account: 'paper', collection: 'snapshot', grantScope: 'offline-preview',
    original: row.id, revision: '1', actor: message.author.role, time: message.create_time,
    precision: 'second', lineage: { branch: row.current_node, parent: row.mapping[row.current_node].parent },
    attachments: message.metadata.attachments.map(file => ({ id: file.id, available: false })),
    coverage: 'selected-branch'
  };
};

function identity(item) {
  const { provider, account, collection, original, revision } = item;
  const key = JSON.stringify([provider, account, collection, original]);
  return {
    sourceKind: provider === 'mail' ? 'email' : 'chat',
    sourceExternalId: createHash('sha256').update(key).digest('hex'),
    sourceVersion: revision
  };
}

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
  const preview = chat(conversations[11]);
  assert.equal(preview.attachments[0].available, false);
  assert.throws(() => recordIntakeSourcePlan(db, plan(preview)), /authenticated authority/);
  assert.equal(loadIntakeSourceAccount(db, identity(preview)), null);
  const a = mail('first', mailbox[2]);
  const b = mail('second', mailbox[2]);
  assert.notDeepEqual(identity(a), identity(b));
  const read = () => [a, b].map(item => loadIntakeSourceAccount(db, identity(item)));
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
