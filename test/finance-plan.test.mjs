import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openCommandCenterMetadataService } from '../src/metadata/service.mjs';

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
