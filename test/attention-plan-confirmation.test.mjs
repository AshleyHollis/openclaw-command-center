import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { previewAttentionPlan } from '../src/attention/plan-preview-tool.mjs';
import { BRIDGE_CONTRACTS, validateBridgeRequest } from '../src/bridge/contracts.mjs';
import { registerBridgeMethods } from '../src/bridge/register.mjs';
import { openCommandCenterMetadataService } from '../src/metadata/service.mjs';
import { normalizeAttentionOutcome } from '../src/open-loops/attention-plan-outcome.mjs';
import { applyAttentionPlanReminders, isAttentionPlanReminder, readAttentionPlanReminderStatus, repairAttentionPlanReminder, rescheduleAttentionPlanReminder, skipAttentionPlanReminder, stopAttentionPlanReminders } from '../src/open-loops/attention-plan-reminders.mjs';
import { sourceError } from '../src/sources/errors.mjs';
import { AuthoritativeSourceService } from '../src/sources/service.mjs';

const clock = () => Date.parse('2032-02-27T00:00:00Z');
const topicId = 'fictional-maintenance';
const referenceId = 'fictional-maintenance-chat';
const sessionId = 'fictional-current-session';
const draft = { planId: 'fictional-maintenance-plan', timeZone: 'Australia/Brisbane', steps: [
  { stepId: 'inspect', title: 'Inspect the equipment', completionCondition: 'Record the observed condition.',
    planned: { kind: 'all-day', date: '2032-02-28' }, due: { kind: 'all-day', date: '2032-02-29' }, reminder: { kind: 'none' } },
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
  const capabilities = { sessions: true, scheduler: true };
  let metadata = openCommandCenterMetadataService({ stateDir, capabilities });
  t.after(async () => { metadata.close(); await rm(stateDir, { recursive: true, force: true }); });
  metadata.createTopic({ topicId, paraCategory: 'project', lifecycle: 'active' });
  metadata.createSourceReference({ version: 1, referenceId, topicId, sourceSystem: 'openclaw', sourceKind: 'session', externalSourceId: 'agent:main:fictional-maintenance' });
  metadata.setSessionState({ referenceId, sessionId, status: 'open', isPrimary: true });
  return {
    stateDir,
    get metadata() { return metadata; },
    restart() { metadata.close(); metadata = openCommandCenterMetadataService({ stateDir, capabilities }); }
  };
}

test('selected Planner work survives move, reschedule, completion and repeated capture', async t => {
  const instance = await fixture(t);
  const batch = { planId: 'a'.repeat(64), timeZone: 'Australia/Brisbane', steps: ['Check supplies', 'Compare estimates'].map((title, index) => ({
    stepId: String(index).repeat(64), title, completionCondition: title, due: { kind: 'none' }, reminder: { kind: 'none' }
  })) };
  const input = command('fictional-selection', batch);
  const receipt = instance.metadata.confirmAttentionPlanCards(input, authority, { clock });
  assert.deepEqual(receipt.steps.map(step => step.status), ['created', 'created']);
  const loopId = receipt.steps[0].loopId;
  const move = organization => {
    const before = instance.metadata.getOpenLoop(loopId);
    const request = { logicalOperationId: 'fictional-organize-' + before.revision, expectedRevision: before.revision,
      loopId, actorId: authority.principalId, organization, updatedAt: new Date(clock()).toISOString() };
    const applied = instance.metadata.organizeOpenLoop(request);
    instance.restart();
    assert.deepEqual(instance.metadata.getOpenLoop(loopId), applied.loop);
    assert.equal(instance.metadata.organizeOpenLoop(request).disposition, 'duplicate');
    return applied.loop;
  };
  assert.equal(move({ action: 'start' }).state, 'action-running');
  for (const plannedAt of ['2032-02-28T03:00:00.000Z', '2032-02-29T04:00:00.000Z']) {
    assert.equal(move({ action: 'plan', plannedAt }).attention.plannedAt, plannedAt);
  }
  assert.equal(move({ action: 'complete' }).state, 'resolved');
  assert.deepEqual(instance.metadata.confirmAttentionPlanCards(input, authority, { clock }), receipt);
  assert.equal(instance.metadata.getOpenLoop(loopId).state, 'resolved');
  assert.equal(instance.metadata.listOpenLoops().length, 2);
  const additional = { ...batch.steps[0], stepId: '2'.repeat(64), title: 'Get a second quote', completionCondition: 'Get a second quote' };
  const next = command('fictional-second-selection', { ...batch, steps: [batch.steps[0], additional] });
  const second = instance.metadata.confirmAttentionPlanCards(next, authority, { clock });
  assert.deepEqual(second.steps.map(step => step.status), ['preserved', 'created']);
  assert.equal(second.steps[0].loopId, loopId);
  instance.restart();
  assert.equal(instance.metadata.getOpenLoop(loopId).state, 'resolved');
  assert.equal(instance.metadata.listOpenLoops().length, 3);
});

test('one confirmation records the ready cards atomically and replays the exact receipt after restart', async t => {
  const instance = await fixture(t);
  const first = command('fictional-confirmation');
  const receipt = instance.metadata.confirmAttentionPlanCards(first, authority, { clock });
  assert.deepEqual(receipt.steps.map(step => step.status), ['created', 'created', 'blocked']);
  assert.equal(receipt.steps[1].reminder.status, 'unavailable');
  const inspect = instance.metadata.getOpenLoop(receipt.steps[0].loopId);
  assert.equal(inspect.dueDate, '2032-02-29');
  assert.equal(inspect.dueTimeZone, draft.timeZone);
  assert.equal(inspect.attention.plannedDate, '2032-02-28');
  assert.equal(inspect.attention.plannedTimeZone, draft.timeZone);
  assert.equal(inspect.attention.plannedAt, undefined);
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

test('the same draft identifiers resolve independently in two Conversations in one Topic', async t => {
  const { metadata } = await fixture(t);
  const other = { ...authority, referenceId: 'fictional-other-chat', sessionId: 'fictional-other-session' };
  metadata.createSourceReference({ version: 1, referenceId: other.referenceId, topicId, sourceSystem: 'openclaw',
    sourceKind: 'session', externalSourceId: 'agent:main:fictional-other' });
  metadata.setSessionState({ referenceId: other.referenceId, sessionId: other.sessionId, status: 'open', isPrimary: false });
  const existing = metadata.confirmAttentionPlanCards(command('fictional-first-conversation'), authority, { clock });
  const inspection = existing.steps[0];
  assert.deepEqual([...metadata.readPreservedAttentionPlanSteps(draft, authority)], ['inspect', 'call']);
  assert.deepEqual([...metadata.readPreservedAttentionPlanSteps(draft, other)], []);
  assert.equal(metadata.inspectAttentionPlanStep(draft.planId, 'inspect', other), null);
  const revision = structuredClone(draft);
  revision.steps[0].revise = true;
  assert.deepEqual(metadata.readAttentionPlanRevisionTargets(revision, other).get('inspect'), { status: 'no-existing-card' });

  const separate = metadata.confirmAttentionPlanCards(command('fictional-second-conversation'), other, { clock });
  assert.equal(separate.steps[0].status, 'created');
  assert.notEqual(separate.steps[0].loopId, inspection.loopId);
  assert.equal(metadata.inspectAttentionPlanStep(draft.planId, 'inspect', authority).loopId, inspection.loopId);
  assert.equal(metadata.inspectAttentionPlanStep(draft.planId, 'inspect', other).loopId, separate.steps[0].loopId);
  assert.equal(metadata.listOpenLoops().length, 4);
});

test('a card-only approval remains card-only after gaining scheduler authority', async t => {
  const { metadata } = await fixture(t);
  const timed = structuredClone(draft);
  timed.steps[1].reminder.channel = 'main-session';
  const cardOnly = { ...authority, canScheduleReminder: false };
  const writer = { ...authority, canScheduleReminder: true };
  const reviewed = previewAttentionPlan(timed, clock(), { canScheduleReminder: false });
  const request = { logicalOperationId: 'fictional-card-only', draft: timed, previewDigest: reviewed.previewDigest };
  assert.throws(() => metadata.confirmAttentionPlanCards(request, writer, { clock }), { code: 'conflict' });
  assert.deepEqual(metadata.listOpenLoops(), []);
  const accepted = metadata.confirmAttentionPlanCards(request, cardOnly, { clock });
  assert.equal(accepted.reminderPublicationAllowed, false);
  const replay = metadata.confirmAttentionPlanCards(request, writer, { clock });
  assert.deepEqual(replay, accepted);
  const readback = await applyAttentionPlanReminders(replay, { metadata, assertCurrent() {}, clock,
    nativeRequest() { assert.fail('The card-only receipt cannot publish a Reminder.'); } });
  assert.deepEqual(readback.steps[1].reminder, { status: 'unavailable', reason: 'notification-requires-fresh-approval' });
});

test('a reviewed organization batch leaves a competing Inbox edit intact and replays each receipt after restart', async t => {
  const instance = await fixture(t);
  const [inspection, appointment] = instance.metadata.confirmAttentionPlanCards(command('fictional-bulk-seed'), authority, { clock }).steps;
  const selection = [inspection, appointment].map(({ loopId, revision }) => ({ loopId, expectedRevision: revision }));
  const request = { selection, organization: { action: 'plan', plannedAt: '2032-02-28T05:00:00Z' } };
  const before = instance.metadata.listOpenLoops();
  const preview = instance.metadata.previewAttentionOrganization(request, authority, { clock });
  assert.deepEqual(preview.items.map(item => item.status), ['ready', 'ready']);
  assert.deepEqual(instance.metadata.listOpenLoops(), before);
  const unavailable = instance.metadata.previewAttentionOrganization({
    ...request, selection: [{ loopId: 'another-fictional-scope', expectedRevision: 1 }]
  }, authority, { clock });
  assert.deepEqual(unavailable.items, [{ loopId: 'another-fictional-scope', status: 'unavailable' }]);
  assert.equal(unavailable.previewDigest, undefined);
  const otherReference = 'fictional-same-topic-other-chat';
  instance.metadata.createSourceReference({ version: 1, referenceId: otherReference, topicId, sourceSystem: 'openclaw',
    sourceKind: 'session', externalSourceId: 'agent:main:fictional-same-topic-other' });
  instance.metadata.setSessionState({ referenceId: otherReference, sessionId: 'fictional-other-session', status: 'open', isPrimary: false });
  const sameTopicOtherChat = instance.metadata.previewAttentionOrganization(request, {
    ...authority, referenceId: otherReference, sessionId: 'fictional-other-session'
  }, { clock });
  assert.deepEqual(sameTopicOtherChat.items, selection.map(({ loopId }) => ({ loopId, status: 'unavailable' })));
  assert.equal(sameTopicOtherChat.previewDigest, undefined);
  assert.throws(() => instance.metadata.previewAttentionOrganization({ ...request, selection: [...selection, selection[0]] },
    authority, { clock }), { code: 'invalid-request' });
  assert.throws(() => instance.metadata.previewAttentionOrganization({
    ...request, selection: Array.from({ length: 21 }, (_, index) => ({ loopId: `fictional-${index}`, expectedRevision: 1 }))
  }, authority, { clock }), { code: 'invalid-request' });

  const confirmation = { ...request, logicalOperationId: 'fictional-reviewed-bulk', previewDigest: preview.previewDigest };
  assert.throws(() => instance.metadata.confirmAttentionOrganization(confirmation, { ...authority, principalId: 'another-fictional-operator' },
    { clock }), { code: 'conflict' });
  assert.throws(() => instance.metadata.confirmAttentionOrganization(confirmation, { ...authority, sessionId: 'another-incarnation' },
    { clock }), { code: 'conflict' });
  let checks = 0;
  assert.throws(() => instance.metadata.confirmAttentionOrganization(confirmation, {
    ...authority, assertCurrent() { if (++checks === 2) throw new Error('Fictional authority expired'); }
  }, { clock }), /Fictional authority expired/u);
  assert.deepEqual(instance.metadata.listOpenLoops(), before);

  const inboxEdit = instance.metadata.organizeOpenLoop({ ...selection[1], actorId: authority.principalId,
    logicalOperationId: 'fictional-competing-inbox-edit', organization: { action: 'set-priority', importance: 'high' } });
  const saved = instance.metadata.confirmAttentionOrganization(confirmation, authority, { clock });
  assert.deepEqual(saved.items.map(item => [item.loopId, item.status]), [[inspection.loopId, 'applied'], [appointment.loopId, 'conflict']]);
  assert.equal(Date.parse(saved.items[0].loop.attention.plannedAt), Date.parse(request.organization.plannedAt));
  assert.equal(saved.items[0].loop.dueDate, '2032-02-29');
  assert.deepEqual(instance.metadata.getOpenLoop(appointment.loopId), inboxEdit.loop);
  instance.restart();
  assert.deepEqual(instance.metadata.confirmAttentionOrganization(confirmation, authority), saved);
  const changed = { ...request, organization: { action: 'keep' } };
  assert.throws(() => instance.metadata.confirmAttentionOrganization({ ...confirmation, ...changed }, authority), { code: 'conflict' });

  const current = selection.map(({ loopId }) => ({ loopId, expectedRevision: instance.metadata.getOpenLoop(loopId).revision }));
  const fresh = { selection: current, organization: { action: 'wait' } };
  const another = instance.metadata.previewAttentionOrganization(fresh, authority, { clock });
  assert.throws(() => instance.metadata.confirmAttentionOrganization({
    ...fresh, previewDigest: another.previewDigest, logicalOperationId: confirmation.logicalOperationId
  }, authority, { clock }), { code: 'open-loop-intent-mismatch' });
});

test('revising selected unfinished plan steps keeps concurrent manual edits and existing history', async t => {
  const instance = await fixture(t);
  const [inspection, appointment] = instance.metadata.confirmAttentionPlanCards(command('fictional-maintenance-initial'), authority, { clock }).steps;
  const changed = structuredClone(draft);
  Object.assign(changed.steps[0], { revise: true, title: 'Inspect revised equipment', planned: { kind: 'none' }, due: { kind: 'none' } });
  Object.assign(changed.steps[1], { revise: true, title: 'Call a different repairer' });
  function review(logicalOperationId, input = changed) {
    const { metadata } = instance;
    const preview = previewAttentionPlan(input, clock(), {
      preservedStepIds: metadata.readPreservedAttentionPlanSteps(input, authority),
      revisionTargets: metadata.readAttentionPlanRevisionTargets(input, authority),
      completedDependencies: metadata.readCompletedAttentionPlanDependencies(input, authority)
    });
    return { logicalOperationId, previewDigest: preview.previewDigest, draft: input };
  }
  const stale = review('fictional-maintenance-stale');
  const manuallyEdited = instance.metadata.getOpenLoop(appointment.loopId);
  instance.metadata.reconcileOpenLoop({ schemaVersion: 1, logicalOperationId: 'fictional-inbox-edit', expectedRevision: manuallyEdited.revision,
    loop: { ...manuallyEdited, title: 'Manual appointment title', revision: manuallyEdited.revision + 1 } });
  assert.throws(() => instance.metadata.confirmAttentionPlanCards(stale, authority, { clock }), { code: 'conflict' });
  assert.equal(instance.metadata.getOpenLoop(inspection.loopId).title, draft.steps[0].title);
  const approved = review('fictional-maintenance-reviewed');
  const receipt = instance.metadata.confirmAttentionPlanCards(approved, authority, { clock });
  assert.deepEqual(receipt.steps.map(step => step.status), ['revised', 'preserved', 'blocked']);
  assert.equal(receipt.steps[1].reason, 'changed-outside-plan');
  assert.equal(instance.metadata.getOpenLoop(appointment.loopId).title, 'Manual appointment title');
  const revised = instance.metadata.getOpenLoop(inspection.loopId);
  assert.equal(revised.title, changed.steps[0].title);
  assert.equal(revised.dueDate, undefined);
  assert.equal(revised.attention.plannedDate, undefined);
  instance.restart();
  assert.deepEqual(instance.metadata.confirmAttentionPlanCards(approved, authority, { clock }), receipt);
  const unchanged = instance.metadata.confirmAttentionPlanCards(review('fictional-maintenance-unchanged'), authority, { clock });
  assert.equal(unchanged.steps[0].reason, 'unchanged');
  const complete = instance.metadata.getOpenLoop(inspection.loopId);
  instance.metadata.reconcileOpenLoop({ schemaVersion: 1, logicalOperationId: 'fictional-inbox-finish', expectedRevision: complete.revision,
    loop: { ...complete, state: 'resolved', revision: complete.revision + 1 } });
  const later = instance.metadata.confirmAttentionPlanCards(review('fictional-maintenance-finished'), authority, { clock });
  assert.equal(later.steps[0].reason, 'finished');
  assert.equal(instance.metadata.getOpenLoop(inspection.loopId).state, 'resolved');
});

test('only a completed prerequisite in the original Conversation releases a dependent step for fresh review', async t => {
  const { metadata } = await fixture(t);
  const first = metadata.confirmAttentionPlanCards(command('fictional-prerequisites'), authority, { clock });
  const [inspection, appointment] = first.steps;
  assert.deepEqual(first.steps.map(item => item.status), ['created', 'created', 'blocked']);
  const basis = () => ({
    preservedStepIds: metadata.readPreservedAttentionPlanSteps(draft, authority),
    completedDependencies: metadata.readCompletedAttentionPlanDependencies(draft, authority)
  });
  const preview = logicalOperationId => ({ ...command(logicalOperationId),
    previewDigest: previewAttentionPlan(draft, clock(), basis()).previewDigest });
  const transition = (item, state) => {
    const loop = metadata.getOpenLoop(item.loopId);
    metadata.reconcileOpenLoop({ schemaVersion: 1, logicalOperationId: `fictional-${item.stepId}-${state}`,
      expectedRevision: loop.revision, loop: { ...loop, state, revision: loop.revision + 1 } });
  };
  transition(inspection, 'cancelled');
  assert.deepEqual([...basis().completedDependencies], []);
  const draftBeforeCompletion = preview('fictional-review-before-completion');
  transition(inspection, 'resolved');
  assert.deepEqual([...basis().completedDependencies.keys()], ['inspect']);
  assert.deepEqual([...metadata.readCompletedAttentionPlanDependencies(draft, { ...authority, sessionId: 'foreign-incarnation' })], []);
  assert.throws(() => metadata.confirmAttentionPlanCards(draftBeforeCompletion, authority, { clock }), { code: 'conflict' });
  const draftBeforeReopen = preview('fictional-review-before-reopen');
  transition(inspection, 'confirmed');
  assert.throws(() => metadata.confirmAttentionPlanCards(draftBeforeReopen, authority, { clock }), { code: 'conflict' });
  assert.equal(metadata.listOpenLoops().length, 2);
  const current = metadata.getOpenLoop(inspection.loopId);
  const logicalOperationId = '8a47c432-392d-4786-9a48-785028e1d434';
  const approved = normalizeAttentionOutcome({ kind: 'done', detail: 'Fictional inspection finished.' }, logicalOperationId);
  metadata.recordAttentionPlanOutcome({ logicalOperationId, loopId: inspection.loopId, expectedRevision: current.revision,
    expectedTopicRevision: 0, outcome: approved }, authority, undefined, { clock });
  const second = metadata.confirmAttentionPlanCards(preview('fictional-review-completed'), authority, { clock });
  assert.deepEqual(second.steps.map(item => item.status), ['preserved', 'preserved', 'created']);
  assert.equal(second.steps[1].loopId, appointment.loopId);
  assert.equal(metadata.listOpenLoops().length, 3);
});

test('an approved outcome checks the exact card revision and replays once after restarting SQLite', async t => {
  const instance = await fixture(t);
  const [step] = instance.metadata.confirmAttentionPlanCards(command('fictional-outcome-plan'), authority, { clock }).steps;
  const logicalOperationId = 'd7a5637c-3f07-4517-8ec4-8d20a50b4535';
  const outcome = normalizeAttentionOutcome({ kind: 'checked-no-action', detail: 'Fictional check completed. No action taken.' }, logicalOperationId);
  const input = { logicalOperationId, loopId: step.loopId, expectedRevision: step.revision, expectedTopicRevision: 0, outcome };
  const record = (request, caller = authority) => instance.metadata.recordAttentionPlanOutcome(request, caller, undefined, { clock });
  assert.throws(() => record({ ...input, expectedRevision: step.revision + 1 }), { code: 'conflict' });
  assert.equal(instance.metadata.getOpenLoop(step.loopId).revision, step.revision);
  const receipt = record(input);
  assert.equal(receipt.state, 'resolved');
  assert.equal(receipt.revision, step.revision + 1);
  instance.restart();
  assert.deepEqual(record(input), receipt);
  assert.throws(() => record({ ...input, outcome: { ...outcome, detail: 'Changed report' } }), { code: 'open-loop-intent-mismatch' });
  assert.throws(() => record(input, { ...authority, sessionId: 'fictional-different-session' }), { code: 'conflict' });
  assert.equal(instance.metadata.getOpenLoop(step.loopId).evidenceObservationIds.length, 2);
});

test('a committed reminder with a lost response recovers after restart without creating another job', async t => {
  const instance = await fixture(t);
  const input = structuredClone(draft);
  input.steps[1].reminder = { ...input.steps[1].reminder, time: '10:30', channel: 'main-session' };
  const request = command('fictional-reminder-confirmation', input);
  const receipt = instance.metadata.confirmAttentionPlanCards(request, authority, { clock });
  const calls = [];
  let job, canRead = false;
  const schedule = () => applyAttentionPlanReminders(receipt, {
    metadata: instance.metadata, coordinator: new AuthoritativeSourceService({ metadata: instance.metadata }).coordinator,
    assertCurrent: authority.assertCurrent, clock,
    async nativeRequest(method, params, assertCommitCurrent) {
      calls.push(method);
      assertCommitCurrent();
      if (method === 'cron.get') {
        if (!canRead) throw sourceError('unknown', 'Fictional Cron is temporarily unreachable.');
        assert.equal(params.id, job.id);
        return structuredClone(job);
      }
      assert.equal(method, 'cron.add');
      assert.equal(job, undefined);
      job = { ...structuredClone(params), configRevision: 'fictional-config-revision' };
      throw sourceError('timeout', 'Fictional Cron response lost after commit.');
    }
  });
  assert.equal((await schedule()).steps[1].reminder.status, 'unknown');
  assert.deepEqual(calls, ['cron.add', 'cron.get']);
  instance.restart();
  canRead = true;
  assert.deepEqual(instance.metadata.confirmAttentionPlanCards(request, authority, { clock }), receipt);
  const recovered = await schedule();
  assert.equal(recovered.steps[1].reminder.status, 'scheduled');
  assert.equal(recovered.steps[1].reminder.jobId, job.id);
  assert.equal(recovered.steps[2].status, 'blocked');
  assert.deepEqual(job.schedule, { kind: 'at', at: '2032-02-29T00:30:00.000Z' });
  assert.deepEqual(await schedule(), recovered);
  assert.deepEqual(calls, ['cron.add', 'cron.get', 'cron.get', 'cron.get']);
  assert.equal(instance.metadata.getOperation(job.id).resultIdentity, job.id);
  assert.equal(instance.metadata.listOpenLoops().length, 2);
});

test('a fresh signed status can repair the exact future notification after losing the confirmation page', async t => {
  const instance = await fixture(t);
  const input = structuredClone(draft);
  input.steps[1].reminder = { ...input.steps[1].reminder, channel: 'main-session' };
  const receipt = instance.metadata.confirmAttentionPlanCards(command('fictional-card-before-schedule', input), authority, { clock });
  const { loopId, revision } = receipt.steps[1];
  instance.restart();
  const savedCard = instance.metadata.getOpenLoop(loopId);
  let calls = 0;
  let job;
  const owners = () => ({ metadata: instance.metadata, clock, assertCurrent: authority.assertCurrent,
    coordinator: new AuthoritativeSourceService({ metadata: instance.metadata }).coordinator,
    async nativeRequest(method, params, guard) {
      guard();
      if (method === 'cron.get') return job;
      assert.equal(method, 'cron.add');
      ++calls;
      job = { ...params, configRevision: 'fictional-recovered-notification' };
      return job;
    } });
  const read = () => readAttentionPlanReminderStatus({ loopId }, authority, { ...owners(), readJob() { return job; } });
  const initial = await read();
  assert.deepEqual(initial.repair, { expectedRevision: revision, expectedTopicRevision: 0 });
  const repair = { ...initial.repair, loopId };
  await assert.rejects(repairAttentionPlanReminder({ ...repair, expectedRevision: revision + 1 }, authority, owners()), { code: 'conflict' });
  await assert.rejects(repairAttentionPlanReminder(repair, { ...authority, sessionId: 'fictional-unrelated' }, owners()), { code: 'unavailable' });
  assert.equal(calls, 0);
  assert.equal((await repairAttentionPlanReminder(repair, authority, owners())).status, 'scheduled');
  assert.equal((await repairAttentionPlanReminder(repair, authority, owners())).status, 'scheduled');
  assert.equal(calls, 1);
  assert.equal((await read()).repair, undefined);
  assert.deepEqual(instance.metadata.getOpenLoop(loopId), savedCard);
});

test('unsupported channels, elapsed times, and revoked caller authority cannot schedule a job', async t => {
  const { metadata } = await fixture(t);
  const rejected = metadata.confirmAttentionPlanCards(command('fictional-unsupported-reminder'), authority, { clock });
  const options = { metadata, coordinator: new AuthoritativeSourceService({ metadata }).coordinator,
    assertCurrent: authority.assertCurrent, clock, nativeRequest: () => assert.fail('Cron must not be called') };
  assert.equal((await applyAttentionPlanReminders(rejected, options)).steps[1].reminder.reason, 'unsupported-delivery-channel');
  const input = structuredClone(draft);
  input.planId = 'fictional-elapsed-reminder-plan';
  input.steps[1].reminder.channel = 'main-session';
  const elapsed = metadata.confirmAttentionPlanCards(command('fictional-elapsed-reminder', input), authority, { clock });
  assert.equal((await applyAttentionPlanReminders(elapsed, { ...options, clock: () => Date.parse('2032-02-29T00:00:00Z') })).steps[1].reminder.status, 'not-applied');
  assert.equal((await applyAttentionPlanReminders(elapsed, { ...options, nativeRequest: undefined })).steps[1].reminder.reason,
    'native-reminder-admin-authority-required');
  const revoked = { ...options, assertCurrent() { throw sourceError('unauthenticated', 'Fictional authority revoked.'); } };
  assert.equal((await applyAttentionPlanReminders(elapsed, revoked)).steps[1].reminder.status, 'unavailable');
});

test('a one-off renewal notification reschedules the same Cron job and recovers a lost response independently of the due date', async t => {
  const instance = await fixture(t);
  const input = structuredClone(draft);
  input.steps[1].reminder = { ...input.steps[1].reminder, time: '10:30', channel: 'main-session' };
  const receipt = instance.metadata.confirmAttentionPlanCards(command('fictional-renewal-notification', input), authority, { clock });
  const { loopId } = receipt.steps[1];
  let job, hidden = false, updates = 0, loseNextUpdate = true;
  const nativeRequest = async (method, params, guard) => {
    guard();
    if (method === 'cron.add') {
      assert.equal(job, undefined);
      return job = { ...structuredClone(params), configRevision: 'fictional-original-config' };
    }
    assert.equal(params.id, job.id);
    if (method === 'cron.get') {
      if (hidden) throw sourceError('timeout', 'Fictional read unavailable after write.');
      return structuredClone(job);
    }
    assert.equal(method, 'cron.update');
    assert.equal(params.expectedConfigRevision, job.configRevision);
    ++updates;
    job = { ...job, ...structuredClone(params.patch), configRevision: `fictional-changed-config-${updates}` };
    if (!loseNextUpdate) return job;
    loseNextUpdate = false;
    hidden = true;
    throw sourceError('timeout', 'Fictional update response lost.');
  };
  const owners = () => ({ metadata: instance.metadata, assertCurrent: authority.assertCurrent, clock, nativeRequest,
    coordinator: new AuthoritativeSourceService({ metadata: instance.metadata }).coordinator });
  await applyAttentionPlanReminders(receipt, owners());
  const status = () => readAttentionPlanReminderStatus({ loopId }, authority, { ...owners(), readJob: id => nativeRequest('cron.get', { id }, authority.assertCurrent) });
  const [before] = (await status()).occurrences;
  assert.equal(before.at, '2032-02-29T00:30:00Z');
  const card = instance.metadata.getOpenLoop(loopId);
  const change = { ...before.reschedule, loopId, logicalOperationId: 'e94b84ce-8715-481e-b66f-a1eb8d993a5a', at: '2032-02-29T01:15:00.000Z' };
  await assert.rejects(rescheduleAttentionPlanReminder({ ...change, expectedRevision: card.revision + 1 }, authority, owners()), { code: 'conflict' });
  await assert.rejects(rescheduleAttentionPlanReminder(change, { ...authority, sessionId: 'fictional-foreign-session' }, owners()), { code: 'unavailable' });
  assert.equal(updates, 0);
  assert.equal((await rescheduleAttentionPlanReminder(change, authority, owners())).status, 'unknown');
  hidden = false;
  instance.restart();
  const recovered = await rescheduleAttentionPlanReminder(change, authority, owners());
  assert.equal(recovered.status, 'rescheduled');
  assert.deepEqual(await rescheduleAttentionPlanReminder(change, authority, owners()), recovered);
  assert.equal(updates, 1);
  assert.deepEqual(instance.metadata.getOpenLoop(loopId), card);
  const [after] = (await status()).occurrences;
  assert.equal(after.at, change.at);
  assert.equal(after.schedule, 'scheduled');
  loseNextUpdate = true;
  const secondChange = { ...change, ...after.reschedule, logicalOperationId: '78ac63b3-8871-4469-9e15-62761894ee8b',
    at: '2032-02-29T01:50:00.000Z' };
  assert.equal((await rescheduleAttentionPlanReminder(secondChange, authority, owners())).status, 'unknown');
  const marked = structuredClone(job);
  hidden = false;
  job = { ...job, schedule: { kind: 'at', at: '2032-02-29T02:45:00.000Z' }, configRevision: 'fictional-out-of-band' };
  assert.equal((await status()).occurrences[0].schedule, 'changed');
  const decision = instance.metadata.recordOpenLoopDecision({ schemaVersion: 1, logicalOperationId: 'fictional-renewal-resolved',
    loopId, expectedRevision: card.revision, decision: 'resolve', rationale: 'Fictional renewal review finished.',
    actorId: authority.principalId, updatedAt: new Date(clock()).toISOString() });
  assert.equal(decision.loop.state, 'resolved');
  const stop = instance.metadata.getAttentionPlanReminderStop(loopId);
  assert.equal(stop.loopId, loopId);
  assert.equal((await stopAttentionPlanReminders(stop, owners())).status, 'partial');
  assert.equal(updates, 2);
  job = marked;
  instance.restart();
  assert.notEqual(instance.metadata.getOperation(secondChange.logicalOperationId).state, 'applied');
  const retired = await stopAttentionPlanReminders(instance.metadata.getAttentionPlanReminderStop(loopId), owners());
  assert.equal(retired.status, 'stopped');
  assert.equal(job.enabled, false);
  assert.equal(instance.metadata.getOperation(secondChange.logicalOperationId).state, 'applied');
  assert.equal(updates, 3);
  assert.deepEqual(await stopAttentionPlanReminders(stop, owners()), retired);
  assert.equal(updates, 3);
});

test('a no-action report leaves a daily check active and completion commits a durable stop', async t => {
  const instance = await fixture(t);
  const input = structuredClone(draft);
  input.steps[0].reminder = { kind: 'daily', from: '2032-02-28', through: '2032-03-02', time: '17:00', channel: 'main-session' };
  const [card] = instance.metadata.confirmAttentionPlanCards(command('fictional-recurring-check-outcome', input), authority, { clock }).steps;
  const report = (kind, logicalOperationId, expectedRevision) => {
    const outcome = normalizeAttentionOutcome({ kind, detail: 'Fictional observation.' }, logicalOperationId);
    return instance.metadata.recordAttentionPlanOutcome({ logicalOperationId, loopId: card.loopId, expectedRevision,
      expectedTopicRevision: 0, outcome }, authority, undefined, { clock });
  };
  const check = report('checked-no-action', '926385d9-f901-4933-ac0f-a35c39707d84', card.revision);
  assert.equal(check.state, 'confirmed');
  assert.equal(instance.metadata.getAttentionPlanReminderStop(card.loopId), null);
  const done = report('done', 'd979845f-d989-47f9-a4df-aaee6dbb8bc1', check.revision);
  assert.equal(done.state, 'resolved');
  instance.restart();
  assert.equal(instance.metadata.getAttentionPlanReminderStop(card.loopId).stoppedAt, done.observedAt);
});

test('a bounded Brisbane reminder series recovers one occurrence at a time and stops exactly its own jobs', async t => {
  const instance = await fixture(t);
  const input = structuredClone(draft);
  input.planId = 'fictional-brisy-daily';
  input.steps[1].reminder = { kind: 'daily', from: '2032-02-28', through: '2032-03-02', time: '17:00',
    channel: 'main-session', stopWhen: 'When the owner confirms manual dosing has ended' };
  const accepted = command('fictional-accepted-daily', input);
  const receipt = instance.metadata.confirmAttentionPlanCards(accepted, authority, { clock });
  const jobs = new Map();
  let lostCreation = true, lostSnooze = true, lostSkip = true, lostStop = true, additions = 0, updates = 0, hidden;
  const nativeRequest = async (method, params, assertCommitCurrent) => {
    assertCommitCurrent();
    if (method === 'cron.get') {
      if (params.id === hidden) throw sourceError('timeout', 'Fictional readback unavailable.');
      return structuredClone(jobs.get(params.id));
    }
    if (method === 'cron.add') {
      assert.equal(jobs.has(params.id), false);
      const job = { ...structuredClone(params), configRevision: `created-${++additions}` };
      jobs.set(job.id, job);
      if (lostCreation && additions === 2) { lostCreation = false; hidden = job.id; throw sourceError('timeout', 'Fictional add response lost.'); }
      return job;
    }
    assert.equal(method, 'cron.update');
    const prior = jobs.get(params.id);
    assert.equal(params.expectedConfigRevision, prior.configRevision);
    const job = { ...prior, ...structuredClone(params.patch), configRevision: `stopped-${++updates}` };
    jobs.set(job.id, job);
    if (lostSnooze && updates === 1) { lostSnooze = false; hidden = job.id; throw sourceError('timeout', 'Fictional snooze response lost.'); }
    if (lostSkip && updates === 2) { lostSkip = false; hidden = job.id; throw sourceError('timeout', 'Fictional skip response lost.'); }
    if (lostStop && updates === 3) { lostStop = false; hidden = job.id; throw sourceError('timeout', 'Fictional stop response lost.'); }
    return job;
  };
  const owners = () => ({ metadata: instance.metadata, coordinator: new AuthoritativeSourceService({ metadata: instance.metadata }).coordinator,
    assertCurrent: authority.assertCurrent, nativeRequest, clock });
  let result = await applyAttentionPlanReminders(receipt, owners());
  assert.equal(result.steps[1].reminder.status, 'partial');
  assert.deepEqual(result.steps[1].reminder.occurrences.map(row => row.status), ['scheduled', 'unknown', 'scheduled', 'scheduled']);
  instance.restart(); hidden = undefined;
  result = await applyAttentionPlanReminders(receipt, owners());
  assert.equal(result.steps[1].reminder.status, 'scheduled');
  const occurrences = result.steps[1].reminder.occurrences;
  assert.deepEqual(occurrences.map(row => row.at), ['2032-02-28T07:00:00Z', '2032-02-29T07:00:00Z', '2032-03-01T07:00:00Z', '2032-03-02T07:00:00Z']);
  assert.equal(additions, 4);
  const loopId = receipt.steps[1].loopId;
  const [first, second, third] = occurrences;
  const originalFirst = structuredClone(jobs.get(first.jobId));
  const originalSecond = structuredClone(jobs.get(second.jobId));
  jobs.set(first.jobId, { ...originalFirst, enabled: false, configRevision: 'fictional-fired', state: { lastRunAtMs: Date.parse(first.at), lastRunStatus: 'ok', lastDeliveryStatus: 'delivered' } });
  jobs.set(second.jobId, { ...originalSecond, enabled: false, state: { lastRunAtMs: Date.parse(second.at), lastRunStatus: 'ok', lastDeliveryStatus: 'not-delivered' } });
  const readOnly = { metadata: instance.metadata, clock: () => Date.parse(second.at) + 60_000, assertCurrent: authority.assertCurrent,
    readJob(id) { if (id === third.jobId) throw sourceError('unavailable', 'Read unavailable'); return jobs.get(id); } };
  const priorOps = instance.metadata.listOperations();
  const priorRefs = instance.metadata.listSourceReferences();
  const status = await readAttentionPlanReminderStatus({ loopId }, authority, readOnly);
  assert.equal(status.cardState, 'confirmed');
  assert.deepEqual(status.occurrences.map(row => [row.schedule, row.delivery]), [
    ['disabled', 'delivered'], ['disabled', 'not-delivered'], ['unknown', 'unknown'], ['scheduled', 'not-attempted']
  ]);
  assert.deepEqual(status.occurrences.map(row => row.execution), ['completed', 'completed', 'unknown', 'not-run']);
  jobs.get(second.jobId).state.lastDeliveryStatus = 'not-requested';
  const runAt = Date.parse(second.at);
  const checkPost = runId => readAttentionPlanReminderStatus({ loopId }, authority, { ...readOnly, readRunChat(id, at) {
    assert.equal(id, second.jobId); assert.equal(at, runAt);
    return { messages: [{ role: 'assistant', content: [{ type: 'text', text: 'Fictional reminder reply' }],
      openclawAutomation: { kind: 'cron', jobId: id, runId } }] };
  } });
  assert.equal((await checkPost('fictional-unrelated-run')).occurrences[1].delivery, 'unknown');
  assert.equal((await checkPost(`cron:${second.jobId}:${runAt}`)).occurrences[1].delivery, 'posted-in-chat');
  await assert.rejects(readAttentionPlanReminderStatus({ loopId }, { ...authority, sessionId: 'unrelated-incarnation' }, {
    ...readOnly, readJob() { assert.fail('A different Conversation must not reach Cron'); }
  }), { code: 'unavailable' });
  assert.deepEqual((await applyAttentionPlanReminders(receipt, owners())).steps[1].reminder, result.steps[1].reminder);
  assert.deepEqual(instance.metadata.listOperations(), priorOps);
  assert.deepEqual(instance.metadata.listSourceReferences(), priorRefs);
  jobs.set(first.jobId, originalFirst);
  jobs.set(second.jobId, originalSecond);
  const current = () => readAttentionPlanReminderStatus({ loopId }, authority, { ...owners(), readJob: id => jobs.get(id) });
  const occurrence = (await current()).occurrences[2];
  const snooze = { ...occurrence.reschedule, loopId, occurrenceAt: occurrence.occurrenceAt,
    logicalOperationId: 'f6792494-f2c2-48cd-95d7-432469484f03', at: '2032-03-01T08:00:00.000Z' };
  const beforeSnooze = structuredClone(jobs);
  const beforeCard = instance.metadata.getOpenLoop(loopId);
  await assert.rejects(rescheduleAttentionPlanReminder({ ...snooze, at: '2032-03-01T14:00:00.000Z' }, authority, owners()),
    { code: 'invalid-request' });
  assert.equal((await rescheduleAttentionPlanReminder(snooze, authority, owners())).status, 'unknown');
  instance.restart(); hidden = undefined;
  const moved = await rescheduleAttentionPlanReminder(snooze, authority, owners());
  assert.equal(moved.status, 'rescheduled');
  assert.deepEqual(await rescheduleAttentionPlanReminder(snooze, authority, owners()), moved);
  const snoozed = (await current()).occurrences[2];
  assert.equal(snoozed.at, snooze.at);
  assert.equal(snoozed.occurrenceAt, occurrence.occurrenceAt);
  assert.equal(jobs.get(third.jobId).schedule.at, snooze.at);
  const skip = { ...snoozed.skip, loopId, occurrenceAt: snoozed.occurrenceAt, logicalOperationId: '650f3bf9-b4bd-4abf-855a-d17d2a765145' };
  await assert.rejects(skipAttentionPlanReminder({ ...skip, expectedConfigRevision: 'stale' }, authority, owners()), { code: 'conflict' });
  assert.equal((await skipAttentionPlanReminder(skip, authority, owners())).status, 'unknown');
  instance.restart(); hidden = undefined;
  const skipped = await skipAttentionPlanReminder(skip, authority, owners());
  assert.equal(skipped.status, 'skipped');
  assert.deepEqual(await skipAttentionPlanReminder(skip, authority, owners()), skipped);
  assert.deepEqual(instance.metadata.getOpenLoop(loopId), beforeCard);
  assert.equal((await applyAttentionPlanReminders(receipt, owners())).steps[1].reminder.occurrences[2].reason, 'notification-skipped');
  for (const [index, { jobId }] of occurrences.entries()) {
    if (index === 2) assert.equal(jobs.get(jobId).enabled, false);
    else assert.deepEqual(jobs.get(jobId), beforeSnooze.get(jobId));
  }
  const stopInput = { loopId, expectedRevision: receipt.steps[1].revision, logicalOperationId: 'fictional-owner-stop' };
  assert.throws(() => instance.metadata.recordAttentionPlanReminderStop({ ...stopInput, expectedRevision: 999 }, authority), { code: 'conflict' });
  await assert.rejects(readAttentionPlanReminderStatus({ loopId }, authority, {
    ...readOnly,
    metadata: instance.metadata,
    async revalidate() {
      await Promise.resolve();
      instance.metadata.recordAttentionPlanReminderStop(stopInput, authority);
    }
  }), { code: 'conflict' });
  assert.equal(instance.metadata.getOpenLoop(loopId).revision, stopInput.expectedRevision);
  const stop = instance.metadata.recordAttentionPlanReminderStop(stopInput, authority);
  assert.equal((await stopAttentionPlanReminders(stop, owners())).status, 'partial');
  instance.restart(); hidden = undefined;
  const retired = await stopAttentionPlanReminders(instance.metadata.recordAttentionPlanReminderStop(stopInput, authority), owners());
  assert.equal(retired.status, 'stopped');
  assert.equal(updates, 5);
  assert.equal([...jobs.values()].every(job => job.enabled === false), true);
  assert.equal(instance.metadata.getOpenLoop(loopId).revision, stopInput.expectedRevision);
  assert.equal((await applyAttentionPlanReminders(receipt, owners())).steps[1].reminder.status, 'not-applied');
  const proof = { sourceReference: instance.metadata.getSourceReference(occurrences[0].referenceId), job: jobs.get(occurrences[0].jobId) };
  assert.equal(isAttentionPlanReminder(proof, instance.metadata), true);
  assert.equal(isAttentionPlanReminder({ ...proof, job: { ...proof.job, id: 'fictional-other-id' } }, instance.metadata), false);
  assert.equal(instance.metadata.listOpenLoops().length, 2);
  const afterFirstOccurrence = Date.parse('2032-02-29T08:00:00Z');
  assert.throws(() => previewAttentionPlan(input, afterFirstOccurrence), { code: 'invalid-request' });
  const preservedStepIds = instance.metadata.readPreservedAttentionPlanSteps(input, authority);
  assert.deepEqual([...preservedStepIds], ['inspect', 'call']);
  assert.equal(previewAttentionPlan(input, afterFirstOccurrence, { preservedStepIds }).previewDigest, accepted.previewDigest);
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

test('confirmation RPC requires current signed operator write authority and closed reviewed input', async () => {
  const methods = new Map();
  let runtime;
  registerBridgeMethods({
    registerGatewayMethod: (name, handler, registration) => methods.set(name, { handler, registration })
  }, {
    async attentionPlanConfirm(request, authority) {
      runtime = authority;
      runtime.assertCurrent();
      const session = await runtime.readSession(request.sessionKey);
      assert.equal(session.sessionId, request.sessionId);
      confirmed += 1;
      return { schemaVersion: 1, status: 'cards-recorded', planId: draft.planId, topicId, confirmedAt: new Date(clock()).toISOString(),
        steps: [{ stepId: 'inspect', status: 'created', loopId: 'fictional-loop', revision: 1, reminder: { status: 'none', privateField: 'withheld' } }] };
    }
  });
  const method = 'command-center.v1.attention.plan-confirm';
  const { handler, registration } = methods.get(method);
  assert.deepEqual(registration.sessionAccess, { mode: 'write' });
  assert.equal(BRIDGE_CONTRACTS[method].scope, 'operator.write');
  const params = { schemaVersion: 1, ...command('a771227c-b3dd-48ca-aae4-c574b7644d70'),
    sessionKey: 'agent:main:fictional-confirmation', sessionId, expectedTopicRevision: 0 };
  validateBridgeRequest(method, params);
  for (const forged of [{ ...params, topicId }, { ...params, principalId: 'forged-owner' }, { ...params, expectedTopicRevision: undefined }]) {
    assert.throws(() => validateBridgeRequest(method, forged), { code: 'invalid-request' });
  }
  const client = { authenticatedUserProfile: { profileId: 'fictional-native-operator' },
    connId: 'fictional-connection', connect: { role: 'operator', scopes: ['operator.read'] } };
  let current = true, grantCurrent = true, reply, confirmed = 0;
  const sessionAccessAuthority = {
    target: { sessionKey: params.sessionKey, sessionId },
    assertCurrent() {
      if (!grantCurrent) throw sourceError('unauthenticated', 'The native management grant changed.');
    }
  };
  const context = { authenticated: true, getClientConnIds: predicate => new Set(predicate(client) ? [client.connId] : []),
    getGatewayMethodRegistry: () => ({ getHandler(method) {
      assert.equal(method, 'sessions.describe');
      return native => {
        assert.equal(native.client, client);
        native.respond(true, { session: { key: native.params.key, sessionId, sendDisabledReason: 'Fictional native send policy denial' } });
      };
    } }) };
  const request = { req: { id: 'fictional-confirmation' }, params, context, hasCurrentClientAuthority: () => current,
    respond: (ok, result, error) => { reply = { ok, result, error }; } };
  await handler(request);
  assert.equal(reply.error.code, 'unauthenticated');
  await handler({ ...request, client });
  assert.equal(reply.error.code, 'unauthenticated');
  assert.equal(runtime, undefined);
  client.connect.scopes = ['operator.write'];
  await handler({ ...request, client, sessionAccessAuthority });
  assert.equal(reply.error.code, 'unauthenticated');
  client.connect.scopes = ['operator.read', 'operator.write'];
  await handler({ ...request, client });
  assert.equal(reply.error.code, 'unauthenticated');
  await handler({ ...request, client, sessionAccessAuthority: { ...sessionAccessAuthority, target: { sessionKey: params.sessionKey, sessionId: 'other-session' } } });
  assert.equal(reply.error.code, 'unauthenticated');
  assert.equal(confirmed, 0);
  await handler({ ...request, client, sessionAccessAuthority });
  assert.equal(reply.ok, true, JSON.stringify(reply.error));
  assert.equal(confirmed, 1);
  assert.deepEqual(reply.result.result.steps[0], { stepId: 'inspect', status: 'created', loopId: 'fictional-loop', revision: 1, reminder: { status: 'none' } });
  assert.equal(runtime.principalId, client.authenticatedUserProfile.profileId);
  grantCurrent = false;
  assert.throws(() => runtime.assertCurrent(), { code: 'unauthenticated' });
  grantCurrent = true;
  current = false;
  assert.throws(() => runtime.assertCurrent(), { code: 'unauthenticated' });
});

test('Session-bound Reminder mutations keep administrator authority across host versions', async () => {
  const protectedMethods = ['plan-reminders-stop', 'plan-reminder-reschedule', 'plan-reminder-skip', 'plan-reminder-repair'];
  for (const modern of [false, true]) {
    const registered = new Map();
    registerBridgeMethods({
      runtime: { gateway: modern ? { sessionReadMethodAdmissionVersion: 1 } : {} },
      registerGatewayMethod(method, handler, options) { registered.set(method, { handler, options }); }
    }, {});
    for (const action of protectedMethods) {
      const { handler, options } = registered.get(`command-center.v1.attention.${action}`);
      assert.deepEqual(options, { scope: modern ? 'operator.admin' : 'operator.write', sessionAccess: { mode: 'write' } });
      let response;
      await handler({ params: {}, context: { authenticated: true }, client: { connect: { scopes: ['operator.write'] } },
        respond: (...args) => { response = args; } });
      assert.equal(response[0], false);
      assert.match(response[2].message, /Administrator authority/u);
    }
  }
});

test('a Session-only reader can preview a plan only on the admitted native target', async () => {
  const method = 'command-center.v1.attention.plan-preview';
  const sessionKey = 'agent:main:fictional-session-read';
  let registration, handler, loads = 0;
  registerBridgeMethods({
    runtime: { gateway: { sessionReadMethodAdmissionVersion: 1 } },
    registerGatewayMethod(name, callback, options) {
      if (name === method) { handler = callback; registration = options; }
    }
  }, {
    async attentionPlanPreview({ sessionKey: key }, runtime) {
      assert.equal((await runtime.readSession(key)).sessionId, sessionId);
      loads += 1;
      return { schemaVersion: 1, status: 'draft-preview', planId: draft.planId, previewDigest: command('fictional-plan').previewDigest,
        draft, steps: [], topic: { topicId, revision: 0 }, notes: [] };
    }
  });
  assert.deepEqual(registration, { scope: 'operator.read', sessionAccess: { mode: 'read' } });
  const client = { connId: 'fictional-reader', authenticatedUserProfile: { profileId: 'fictional-reader' },
    connect: { role: 'operator', scopes: ['operator.sessions.read'] } };
  const context = { authenticated: true, getGatewayMethodRegistry: () => ({ getHandler: () => native => {
    native.respond(true, { session: { key: native.params.key, sessionId } });
  } }) };
  let reply;
  const request = { req: { id: 'fictional-read' }, params: { schemaVersion: 1, sessionKey, sessionId, draft }, client, context,
    respond: (ok, result, error) => { reply = { ok, result, error }; } };
  await handler(request);
  assert.equal(reply.error.code, 'unauthenticated');
  await handler({ ...request, sessionAccessAuthority: { target: { sessionKey: 'agent:main:wrong', sessionId }, assertCurrent() {} } });
  assert.equal(reply.error.code, 'unauthenticated');
  assert.equal(loads, 0);
  await handler({ ...request, sessionAccessAuthority: { target: { sessionKey, sessionId }, assertCurrent() {} } });
  assert.equal(reply.ok, true, JSON.stringify(reply.error));
  assert.equal(loads, 1);
});

test('the Topic owner checks the exact admitted Session without using a service Session catalog', async t => {
  const { metadata } = await fixture(t);
  const source = new AuthoritativeSourceService({ metadata, capabilities: { sessions: false } });
  const admitted = { sessionKey: 'agent:main:fictional-maintenance', sessionId };
  assert.deepEqual(source.resolveAdmittedSessionTopic(admitted), { ...admitted, status: 'bound', topicId, referenceId });
  assert.throws(() => source.resolveAdmittedSessionTopic({ ...admitted, sessionId: 'fictional-stale-session' }), { code: 'unavailable' });
  metadata.updateTopic({ topicId, expectedRevision: 0, paraCategory: 'archive' });
  assert.throws(() => source.resolveAdmittedSessionTopic(admitted), { code: 'unavailable' });
});
