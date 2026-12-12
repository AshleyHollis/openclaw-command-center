import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { previewAttentionPlan } from '../src/attention/plan-preview-tool.mjs';
import { openCommandCenterMetadataService } from '../src/metadata/service.mjs';

const clock = () => Date.parse('2032-02-27T00:00:00Z');
const topicId = 'fictional-maintenance';
const referenceId = 'fictional-maintenance-chat';
const sessionId = 'fictional-current-session';
const draft = { planId: 'fictional-maintenance-plan', timeZone: 'Australia/Brisbane', steps: [
  { stepId: 'inspect', title: 'Inspect the equipment', completionCondition: 'Record the observed condition.',
    due: { kind: 'all-day', date: '2032-02-29' }, reminder: { kind: 'none' } },
  { stepId: 'call', title: 'Call the fictional repairer', completionCondition: 'Record their response.',
    planned: { kind: 'timed', date: '2032-02-29', time: '11:00' }, due: { kind: 'timed', date: '2032-02-29', time: '12:00' },
    reminder: { kind: 'once', date: '2032-02-29', time: '10:00', channel: 'Fictional Inbox' } },
  { stepId: 'parts', title: 'Review spare parts', completionCondition: 'Record the decision.', dependsOn: ['inspect'],
    due: { kind: 'none' }, reminder: { kind: 'none' } }
] };
const command = (logicalOperationId, input = draft) => ({ logicalOperationId, draft: input, previewDigest: previewAttentionPlan(input, clock()).previewDigest });
const authority = { principalId: 'fictional-operator', topicId, referenceId, sessionId, expectedTopicRevision: 0, assertCurrent() {} };

async function fixture(t) {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'cc-plan-confirmation-'));
  let metadata = openCommandCenterMetadataService({ stateDir, capabilities: { sessions: true } });
  t.after(async () => { metadata.close(); await rm(stateDir, { recursive: true, force: true }); });
  metadata.createTopic({ topicId, paraCategory: 'project', lifecycle: 'active' });
  metadata.createSourceReference({ version: 1, referenceId, topicId, sourceSystem: 'openclaw', sourceKind: 'session', externalSourceId: 'agent:main:fictional-maintenance' });
  metadata.setSessionState({ referenceId, sessionId, status: 'open', isPrimary: true });
  return {
    stateDir,
    get metadata() { return metadata; },
    restart() { metadata.close(); metadata = openCommandCenterMetadataService({ stateDir, capabilities: { sessions: true } }); }
  };
}

test('one confirmation records the ready cards atomically and replays the exact receipt after restart', async t => {
  const instance = await fixture(t);
  const first = command('fictional-confirmation');
  const receipt = instance.metadata.confirmAttentionPlanCards(first, authority, { clock });
  assert.deepEqual(receipt.steps.map(step => step.status), ['created', 'created', 'blocked']);
  assert.equal(receipt.steps[1].reminder.status, 'unavailable');
  const inspect = instance.metadata.getOpenLoop(receipt.steps[0].loopId);
  assert.equal(inspect.dueDate, '2032-02-29');
  assert.equal(inspect.dueTimeZone, draft.timeZone);
  const call = instance.metadata.getOpenLoop(receipt.steps[1].loopId);
  assert.equal(call.dueAt, '2032-02-29T02:00:00Z');
  assert.equal(call.attention.plannedAt, '2032-02-29T01:00:00Z');
  const facts = instance.metadata.getOpenLoopObservation(call.evidenceObservationIds[0]).facts;
  assert.equal(facts.completionCondition, draft.steps[1].completionCondition);
  assert.equal(facts.plannedReminder.channel, draft.steps[1].reminder.channel);
  assert.equal(facts.plannedReminder.at, '2032-02-29T00:00:00Z');
  assert.deepEqual(receipt.steps[2].dependsOn, ['inspect']);
  instance.restart();
  assert.deepEqual(instance.metadata.confirmAttentionPlanCards(first, authority, { clock: () => Date.parse('2032-03-10') }), receipt);
  assert.equal(instance.metadata.listOpenLoops().length, 2);
  const edited = structuredClone(draft);
  edited.steps[0].title = 'An edited draft';
  assert.throws(() => instance.metadata.confirmAttentionPlanCards(command(first.logicalOperationId, edited), authority, { clock }), { code: 'open-loop-intent-mismatch' });
  const newConfirmation = instance.metadata.confirmAttentionPlanCards(command('fictional-other-confirmation', edited), authority, { clock });
  assert.deepEqual(newConfirmation.steps.map(step => step.status), ['preserved', 'preserved', 'blocked']);
  assert.deepEqual(instance.metadata.getOpenLoop(inspect.loopId), inspect);
});

test('rejects changed preview and Session, and rolls back all cards if authority expires at commit', async t => {
  const { metadata } = await fixture(t);
  const first = command('fictional-rolled-back');
  assert.throws(() => metadata.confirmAttentionPlanCards({ ...first, previewDigest: `sha256:${'0'.repeat(64)}` }, authority, { clock }), { code: 'conflict' });
  assert.throws(() => metadata.confirmAttentionPlanCards(first, { ...authority, sessionId: 'fictional-replaced' }, { clock }), { code: 'conflict' });
  let checks = 0;
  assert.throws(() => metadata.confirmAttentionPlanCards(first, {
    ...authority, assertCurrent() { if (++checks === 4) throw new Error('Fictional authority expired'); }
  }, { clock }), /Fictional authority expired/u);
  assert.deepEqual(metadata.listOpenLoops(), []);
  assert.equal(metadata.confirmAttentionPlanCards(first, authority, { clock }).steps[0].status, 'created');
});

test('an interrupted writer publishes neither cards nor a confirmation receipt', async t => {
  const instance = await fixture(t);
  const first = command('fictional-interrupted');
  const serviceUrl = new URL('../src/metadata/service.mjs', import.meta.url).href;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { openCommandCenterMetadataService } from ${JSON.stringify(serviceUrl)};
    const { stateDir, first, authority, now } = JSON.parse(process.argv[1]);
    const metadata = openCommandCenterMetadataService({ stateDir, capabilities: { sessions: true } });
    let checks = 0;
    metadata.confirmAttentionPlanCards(first, { ...authority,
      assertCurrent() { if (++checks === 4) process.exit(91); }
    }, { clock: () => now });
  `, JSON.stringify({ stateDir: instance.stateDir, first, authority, now: clock() })],
  { encoding: 'utf8', timeout: 20_000, windowsHide: true });
  assert.equal(child.status, 91, child.stderr);
  instance.restart();
  assert.deepEqual(instance.metadata.listOpenLoops(), []);
  const receipt = instance.metadata.confirmAttentionPlanCards(first, authority, { clock });
  assert.deepEqual(receipt.steps.map(step => step.status), ['created', 'created', 'blocked']);
});
