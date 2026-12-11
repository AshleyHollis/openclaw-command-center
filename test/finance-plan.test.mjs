import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openCommandCenterMetadataService } from '../src/metadata/service.mjs';
import { seedFinanceBill } from './support/finance-bill-fixture.mjs';

test('saved statement selections fence competing writes, exact replay and revoked authority across reopen', async () => {
  const stateDir = await mkdtemp(path.join(tmpdir(), 'cc-statements-'));
  const open = () => openCommandCenterMetadataService({ stateDir });
  const owner = { topicId: 'fictional-area', principalId: 'fictional-operator' };
  const guard = () => {};
  const selection = {
    agent: 'fictional-agent', vault: 'fictional-vault', id: 'fictional-record', path: 'example.csv', sha256: 'a'.repeat(64),
    coverage: [{ accountId: 'Fictional account', from: '2026-09-01', through: '2026-11-30' }]
  };
  let store = open();
  try {
    const topic = store.createTopic({ topicId: owner.topicId, name: 'Fictional Area', paraCategory: 'area', lifecycle: 'active' });
    store.createTopic({ topicId: 'fictional-other-topic', name: 'Fictional Other', paraCategory: 'area', lifecycle: 'active' });
    const request = { ...owner, expectedTopicRevision: topic.revision, expectedRevision: 0,
      logicalOperationId: randomUUID(), input: { sources: [selection] } };
    const empty = { revision: 0, sources: [] };
    let revoked = false;
    await assert.rejects(store.saveFinanceStatementSelections(request, () => {
      if (revoked) throw new Error('Access revoked');
    }, async () => { revoked = true; }), /revoked/);
    assert.deepEqual(store.getFinanceStatementSelections(owner, guard), empty);
    assert.equal(store.getOperation(request.logicalOperationId), null);
    await assert.rejects(store.saveFinanceStatementSelections(request, guard, async () => {
      throw new Error('Original removed');
    }), /removed/);
    let release;
    const waiting = new Promise(resolve => { release = resolve; });
    const delayed = store.saveFinanceStatementSelections({ ...request, logicalOperationId: randomUUID() }, guard, () => waiting);
    let checks = 0;
    const receipt = await store.saveFinanceStatementSelections(request, guard, async sources => {
      checks++;
      assert.deepEqual(sources, [selection]);
    });
    release();
    await assert.rejects(delayed, { code: 'conflict' });
    assert.equal(receipt.revision, 1);
    assert.equal(checks, 1);
    store.close();
    store = open();
    assert.deepEqual(store.getFinanceStatementSelections(owner, guard), { revision: 1, sources: [selection] });
    assert.deepEqual(store.getFinanceStatementSelections({ ...owner, principalId: 'fictional-other' }, guard), empty);
    assert.deepEqual(store.getFinanceStatementSelections({ ...owner, topicId: 'fictional-other-topic' }, guard), empty);
    await assert.rejects(store.saveFinanceStatementSelections({ ...request, input: { sources: [] } }, guard), { code: 'conflict' });
    const removal = { ...request, expectedRevision: 1, logicalOperationId: randomUUID(), input: { sources: [] } };
    assert.equal((await store.saveFinanceStatementSelections(removal, guard)).revision, 2);
    assert.deepEqual(await store.saveFinanceStatementSelections(request, guard), receipt);
    assert.deepEqual(store.getFinanceStatementSelections(owner, guard), { ...empty, revision: 2 });
  } finally {
    store.close();
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('Cash Plan commits one private revision and exact receipt in SQLite', async () => {
  const stateDir = await mkdtemp(path.join(tmpdir(), 'cc-cash-plan-'));
  const owner = { topicId: 'fictional-area', principalId: 'fictional-operator' };
  const other = { ...owner, principalId: 'fictional-other' };
  const current = () => {};
  const open = () => openCommandCenterMetadataService({ stateDir });
  let store = open();
  try {
    const topic = store.createTopic({ topicId: owner.topicId, name: 'Fictional Area', paraCategory: 'area', lifecycle: 'active' });
    store.createTopic({ topicId: 'fictional-another-topic', paraCategory: 'area', lifecycle: 'active' });
    const expected = { ...owner, expectedRevision: 0, expectedTopicRevision: topic.revision,
      logicalOperationId: randomUUID(), input: {
        start: '2026-10-20', availableCents: 347_500, monthlyCents: 90_000,
        goal: { name: 'Example workshop', targetCents: 700_000, savedCents: 180_000, monthlyCents: 42_000 },
        commitments: [{ name: 'Example renewal', cents: 60_000, upperCents: 70_000, dueOn: null, annual: true }]
      } };
    assert.equal(store.getFinancePlan(owner, current), null);
    let calls = 0;
    assert.throws(() => store.saveFinancePlan(expected, () => { if (++calls === 2) throw new Error('Fixture access revoked'); }), /revoked/);
    assert.equal(store.getFinancePlan(owner, current), null);
    assert.equal(store.getOperation(expected.logicalOperationId), null);
    const received = store.saveFinancePlan(expected, current);
    assert.equal(received.revision, 1);
    assert.equal(store.getFinancePlan(other, current), null);
    assert.equal(store.getFinancePlan({ ...owner, topicId: 'fictional-another-topic' }, current), null);
    assert.ok(!JSON.stringify(store.listOperations()).includes('Example workshop'));
    assert.throws(() => store.saveFinancePlan({ ...expected, ...other }, current), { code: 'conflict' });
    store.close();
    store = open();
    assert.deepEqual(store.getFinancePlan(owner, current).plan, expected.input);
    const editor = open();
    try {
      const later = { ...expected, expectedRevision: 1, logicalOperationId: randomUUID(),
        input: { ...expected.input, availableCents: 420_000 } };
      assert.equal(editor.saveFinancePlan(later, current).revision, 2);
      assert.throws(() => store.saveFinancePlan({ ...later, logicalOperationId: randomUUID() }, current), { code: 'conflict' });
      assert.deepEqual(store.saveFinancePlan(expected, current), received);
      assert.equal(store.getFinancePlan(owner, current).plan.availableCents, 420_000);
      assert.throws(() => store.saveFinancePlan({ ...expected, input: { ...expected.input, monthlyCents: 3 } }, current), { code: 'conflict' });
      assert.throws(() => store.saveFinancePlan({ ...later, expectedRevision: 2, expectedTopicRevision: 99, logicalOperationId: randomUUID() }, current), { code: 'conflict' });
      assert.throws(() => store.saveFinancePlan({ ...later, input: { ...later.input, cancellation: {} } }, current), { code: 'invalid-request' });

      const interrupted = { ...later, expectedRevision: 2, logicalOperationId: randomUUID(),
        input: { ...later.input, monthlyCents: 55_000 } };
      const metadataModule = new URL('../src/metadata/service.mjs', import.meta.url);
      const child = spawn(process.execPath, ['--input-type=module', '-e', `
        import { openCommandCenterMetadataService } from ${JSON.stringify(metadataModule.href)};
        import { writeSync } from 'node:fs';
        const store = openCommandCenterMetadataService({ stateDir: process.argv[1] });
        store.saveFinancePlan(JSON.parse(process.argv[2]), () => {});
        writeSync(1, 'committed');
        process.kill(process.pid, 'SIGKILL');
      `, stateDir, JSON.stringify(interrupted)], { stdio: ['ignore', 'pipe', 'pipe'] });
      let output = '';
      let errors = '';
      child.stdout.setEncoding('utf8').on('data', chunk => { output += chunk; });
      child.stderr.setEncoding('utf8').on('data', chunk => { errors += chunk; });
      const stopped = await new Promise((resolve, reject) => {
        child.once('error', reject);
        child.once('close', (code, signal) => resolve({ code, signal }));
      });
      assert.equal(output, 'committed', errors);
      assert.ok(process.platform === 'win32' ? stopped.code === 1 : stopped.signal === 'SIGKILL', JSON.stringify(stopped));
      assert.equal(store.saveFinancePlan(interrupted, current).revision, 3);
      assert.equal(store.getFinancePlan(owner, current).plan.monthlyCents, 55_000);
    } finally { editor.close(); }
  } finally {
    store.close();
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('links only exact eligible bill revisions and rereads settlement across Topics', async () => {
  const stateDir = await mkdtemp(path.join(tmpdir(), 'cc-linked-bill-'));
  const store = openCommandCenterMetadataService({ stateDir });
  const current = () => {};
  try {
    const owner = { topicId: 'fictional-finances', principalId: 'fictional-owner', timeZone: 'Australia/Brisbane' };
    const topic = store.createTopic({ topicId: owner.topicId, paraCategory: 'area', lifecycle: 'active' });
    const source = store.createTopic({ topicId: 'fictional-home', paraCategory: 'area', lifecycle: 'active' });
    const first = seedFinanceBill(store, { topicId: source.topicId });
    const withoutDate = seedFinanceBill(store, { topicId: source.topicId, dueAt: undefined });
    const foreign = seedFinanceBill(store, { topicId: source.topicId, currency: 'USD' });
    const staleEvidence = seedFinanceBill(store, { topicId: source.topicId, historicalBaseline: true });
    const read = linkedIds => store.listFinancePlanBills({ ...owner, linkedIds }, current).bills;
    const list = new Map(read([]).map(bill => [bill.id, bill]));
    assert.deepEqual([list.get(first.loop.loopId).dueOn, list.get(first.loop.loopId).status], ['2026-11-22', 'available']);
    assert.equal(list.get(first.loop.loopId).topicId, source.topicId);
    assert.equal(list.get(withoutDate.loop.loopId).status, 'missing-terms');
    assert.equal(list.get(foreign.loop.loopId).status, 'missing-terms');
    assert.equal(list.get(staleEvidence.loop.loopId).status, 'missing-evidence');
    const link = { id: first.loop.loopId, revision: first.loop.revision, dueOn: '2026-11-22' };
    const save = { ...owner, logicalOperationId: randomUUID(), expectedRevision: 0, expectedTopicRevision: topic.revision, input: {
      start: '2026-10-20', availableCents: 100_000, monthlyCents: 50_000, goal: null, commitments: [], linkedBills: [link]
    } };
    assert.throws(() => store.saveFinancePlan({ ...save, input: { ...save.input, linkedBills: [{ ...link, dueOn: '2026-11-21' }] } }, current), { code: 'not-applied' });
    assert.throws(() => store.saveFinancePlan({ ...save, input: { ...save.input, linkedBills: [link, link] } }, current), { code: 'invalid-request' });
    assert.equal(store.saveFinancePlan(save, current).revision, 1);
    assert.deepEqual(store.getFinancePlan(owner, current).plan.linkedBills, [link]);
    const corrected = store.recordOpenLoopDecision({ schemaVersion: 1, logicalOperationId: randomUUID(), loopId: first.loop.loopId,
      expectedRevision: first.loop.revision, decision: 'correct-date', dueDate: '2026-11-25', dueTimeZone: 'Australia/Brisbane',
      actorId: owner.principalId, rationale: 'A revised fictional invoice changed the calendar due date.',
      updatedAt: '2026-10-20T03:00:00.000Z' });
    const revised = read([link.id]).find(bill => bill.id === link.id);
    assert.equal(revised.status, 'available');
    assert.equal(revised.dueOn, '2026-11-25');
    assert.equal(revised.revision, corrected.loop.revision);
    assert.throws(() => store.saveFinancePlan({ ...save, principalId: 'fictional-other', logicalOperationId: randomUUID() }, current), { code: 'not-applied' });
    assert.equal(store.saveFinancePlan({ ...save, expectedRevision: 1, logicalOperationId: randomUUID() }, current).revision, 2);
    const currentLink = { id: link.id, dueOn: revised.dueOn, revision: revised.revision };
    assert.equal(store.saveFinancePlan({ ...save, expectedRevision: 2, logicalOperationId: randomUUID(),
      input: { ...save.input, linkedBills: [currentLink] } }, current).revision, 3);
    store.recordOpenLoopPaymentStatus({ schemaVersion: 1, logicalOperationId: randomUUID(), loopId: first.loop.loopId,
      expectedRevision: revised.revision, paymentState: 'paid', actorId: owner.principalId,
      rationale: 'Fictional paid receipt reviewed.', updatedAt: '2026-10-20T04:00:00.000Z' });
    assert.equal(read([]).some(bill => bill.id === link.id), false);
    assert.equal(read([link.id]).find(bill => bill.id === link.id).status, 'closed');
    assert.equal(store.saveFinancePlan({ ...save, expectedRevision: 3, logicalOperationId: randomUUID(),
      input: { ...save.input, linkedBills: [currentLink] } }, current).revision, 4);
    assert.throws(() => store.saveFinancePlan({ ...save, principalId: 'fictional-other', logicalOperationId: randomUUID() }, current), { code: 'not-applied' });
  } finally {
    store.close();
    await rm(stateDir, { recursive: true, force: true });
  }
});
