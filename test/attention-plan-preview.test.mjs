import assert from 'node:assert/strict';
import test from 'node:test';
import { attentionPlanPreviewToolFactory } from '../src/attention/plan-preview-tool.mjs';
import { readAttentionNotificationProposal, readAttentionOrganizationProposal, readAttentionPlanProposal } from '../src/attention/plan-chat-proposal.mjs';

const now = () => Date.parse('2031-11-30T15:00:00Z');
const current = Object.freeze({ assertInvocationCurrent() {} });
const tool = attentionPlanPreviewToolFactory({ now })(current);
const none = { kind: 'none' };
const item = (stepId, fields = {}) => ({
  stepId, title: 'Inspect equipment', completionCondition: 'Record what the inspection found.',
  due: none, reminder: none, ...fields
});
const plan = (steps, timeZone = 'Australia/Brisbane') => ({ planId: 'december-review', timeZone, steps });
const preview = async (...args) => (await tool.execute('fictional-call', plan(...args))).details;

test('the read-only tool flags an unsupported delivery channel before owner review', async () => {
  const reminder = { kind: 'once', date: '2032-02-29', time: '17:00', channel: 'Fictional unsupported channel' };
  const unavailable = (await preview([item('inspect', { reminder })])).steps[0];
  assert.deepEqual(unavailable.reminderAvailability, { status: 'unavailable', reason: 'unsupported-delivery-channel' });
  assert.equal(unavailable.reminder.at, '2032-02-29T07:00:00Z');
  const supported = (await preview([item('inspect', { reminder: { ...reminder, channel: 'main-session' } })])).steps[0];
  assert.equal(supported.reminderAvailability, undefined);
});

test('notification draft requires the exact Conversation and card, a reviewed revision, and canonical UTC minutes', () => {
  const session = { sessionKey: 'agent:main:fictional', sessionId: 'fictional-session' };
  const draft = { loopId: 'fictional-card', expectedRevision: 3, at: '2032-02-29T07:30:00.000Z' };
  const history = (input, role = 'assistant') => ({ ...session, messages: [
    { role, content: `\`\`\`attention-notification\n${JSON.stringify(input)}\n\`\`\`` }
  ] });
  const { expectedRevision, at } = draft;
  assert.deepEqual(readAttentionNotificationProposal(history(draft), session, draft.loopId), { expectedRevision, at });
  const occurrenceAt = '2032-02-29T07:00:00Z';
  assert.deepEqual(readAttentionNotificationProposal(history({ ...draft, occurrenceAt }), session, draft.loopId),
    { expectedRevision, at, occurrenceAt });
  assert.throws(() => readAttentionNotificationProposal(history(draft), session, 'another-card'), { code: 'not-found' });
  assert.throws(() => readAttentionNotificationProposal(history(draft, 'user'), session, draft.loopId), { code: 'not-found' });
  assert.throws(() => readAttentionNotificationProposal(history(draft), { ...session, sessionId: 'another' }, draft.loopId), { code: 'unavailable' });
  for (const patch of [{ at: '2032-02-29T07:30' }, { at: '2032-02-30T07:30:00.000Z' }, { at: '2032-02-29T07:30:05.000Z' },
    { dueAt: draft.at }, { expectedRevision: 0 }, { occurrenceAt: 'fictional-unresolved-time' }]) {
    assert.throws(() => readAttentionNotificationProposal(history({ ...draft, ...patch }), session, draft.loopId), { code: 'invalid-request' });
  }
});

test('native review reads the latest explicit assistant proposal only in the exact Conversation', () => {
  const session = { sessionKey: 'agent:main:fictional', sessionId: 'fictional-session' };
  const proposal = draft => `\`\`\`attention-plan\n${JSON.stringify(draft)}\n\`\`\``;
  const accepted = plan([item('inspect')]);
  const history = { ...session, messages: [
    { role: 'assistant', content: proposal(plan([item('formerly-proposed')])) },
    { role: 'assistant', content: [{ type: 'text', text: proposal(accepted) }] },
    { role: 'user', content: proposal(plan([item('not-an-assistant-proposal')])) }
  ] };
  assert.deepEqual(readAttentionPlanProposal(history, session), accepted);
  assert.throws(() => readAttentionPlanProposal(history, { ...session, sessionId: 'replacement' }), { code: 'unavailable' });
  history.messages.push({ role: 'assistant', content: `${proposal(accepted)}\n${proposal(accepted)}` });
  assert.throws(() => readAttentionPlanProposal(history, session), { code: 'invalid-request' });
});

test('organization review reads one assistant draft in the exact Conversation and ignores pasted user proposals', () => {
  const identity = { sessionKey: 'agent:main:fictional', sessionId: 'fictional-session' };
  const draft = { selection: [{ loopId: 'fictional-card', expectedRevision: 4 }], organization: { action: 'keep' } };
  const proposal = `\`\`\`attention-organization\n${JSON.stringify(draft)}\n\`\`\``;
  const history = { ...identity, messages: [{ role: 'user', content: proposal }] };
  assert.throws(() => readAttentionOrganizationProposal(history, identity), { code: 'not-found' });
  history.messages.push({ role: 'assistant', content: [{ type: 'text', text: proposal }] });
  assert.deepEqual(readAttentionOrganizationProposal(history, identity), draft);
  assert.throws(() => readAttentionOrganizationProposal(history, { ...identity, sessionId: 'fictional-replacement' }), { code: 'unavailable' });
  history.messages.push({ role: 'assistant', content: `${proposal}\n${proposal}` });
  assert.throws(() => readAttentionOrganizationProposal(history, identity), { code: 'invalid-request' });
});

test('Brisbane plan retains completion conditions and blocks dependencies without collapsing due and reminder times', async () => {
  const steps = [
    item('inspect', { due: { kind: 'all-day', date: '2031-12-01' } }),
    item('call', { title: 'Call about an unexpected result', dependsOn: ['inspect'],
      planned: { kind: 'timed', date: '2031-12-02', time: '15:45' },
      due: { kind: 'timed', date: '2031-12-02', time: '16:00' },
      reminder: { kind: 'once', date: '2031-12-02', time: '15:30', channel: 'Inbox' } }),
    item('review-supplies', { dependsOn: ['inspect'], deferReason: 'Wait for owner confirmation.' }),
    item('daily-check', { reminder: { kind: 'daily', from: '2031-12-01', through: '2032-01-03', time: '17:00',
      channel: 'Inbox', stopWhen: 'The owner reports that manual checks have ended.' } })
  ];
  const request = plan(steps);
  const before = structuredClone(request);
  const result = await tool.execute('original', request);
  assert.deepEqual(await tool.execute('retry', request), result);
  assert.deepEqual(request, before);
  assert.deepEqual(JSON.parse(result.content[0].text), result.details);
  const review = result.details;
  assert.equal(review.status, 'draft-preview');
  assert.equal(review.nativeState, 'unchecked');
  assert.equal(review.commit.availability, 'unavailable');
  assert.deepEqual(review.steps.map(step => step.readiness), ['ready-for-review', 'blocked', 'deferred', 'ready-for-review']);
  assert.deepEqual(review.steps[0].due, { kind: 'all-day', date: '2031-12-01', timeZone: 'Australia/Brisbane' });
  assert.equal(review.steps[0].planned, undefined);
  assert.equal(review.steps[1].planned.at, '2031-12-02T05:45:00Z');
  assert.equal(review.steps[1].due.at, '2031-12-02T06:00:00Z');
  assert.equal(review.steps[1].reminder.at, '2031-12-02T05:30:00Z');
  assert.equal(review.steps[1].completionCondition, steps[1].completionCondition);
  assert.equal(review.steps[2].deferReason, 'Wait for owner confirmation.');
  assert.equal(review.steps[3].reminder.first.at, '2031-12-01T07:00:00Z');
  assert.equal(review.steps[3].reminder.last.at, '2032-01-03T07:00:00Z');
  assert.equal(review.steps[3].reminder.occurrenceCount, 34);
  assert.equal(review.steps[3].reminder.stopWhen, steps[3].reminder.stopWhen);
});

test('DST gaps and folds fail explicitly, including inside a recurring preview', async () => {
  const zone = 'America/New_York';
  const errorReason = reason => error => error.code === 'invalid-request' && error.reason === reason;
  await assert.rejects(preview([item('gap', { due: { kind: 'timed', date: '2032-03-14', time: '02:30' } })], zone),
    errorReason('nonexistent-local-time'));
  await assert.rejects(preview([item('fold', { due: { kind: 'timed', date: '2032-11-07', time: '01:30' } })], zone),
    error => errorReason('ambiguous-local-time')(error) && error.offsets.join(',') === '-04:00,-05:00');
  const fold = await preview([item('fold', { due: { kind: 'timed', date: '2032-11-07', time: '01:30', offset: '-05:00' } })], zone);
  assert.equal(fold.steps[0].due.at, '2032-11-07T06:30:00Z');
  await assert.rejects(preview([item('recurring-gap', { reminder: { kind: 'daily', channel: 'Inbox', from: '2032-03-13', through: '2032-03-15', time: '02:30' } })], zone),
    error => errorReason('nonexistent-local-time')(error) && /2032-03-14/.test(error.message));
  const stable = await preview([item('recurring', { reminder: { kind: 'daily', channel: 'Inbox', from: '2032-03-13', through: '2032-03-15', time: '17:00' } })], zone);
  assert.equal(stable.steps[0].reminder.first.at, '2032-03-13T22:00:00Z');
  assert.equal(stable.steps[0].reminder.last.at, '2032-03-15T21:00:00Z');
});

test('bounds the batch and refuses invalid calendar dates, past times, duplicate steps and inconsistent dependencies', async () => {
  await assert.rejects(preview([item('backdated', { due: { kind: 'all-day', date: '2031-11-30' } })]), /today or later/u);
  await assert.rejects(preview([item('backdated', { due: { kind: 'timed', date: '2031-12-01', time: '01:00' } })]), /future/u);
  await assert.rejects(preview([item('date', { due: { kind: 'all-day', date: '2032-02-30' } })]), /calendar date/u);
  await assert.rejects(preview([item('same'), item('same')]), /Duplicate step ID/u);
  await assert.rejects(preview([item('a', { dependsOn: ['b'] }), item('b', { dependsOn: ['a'] })]), /cycle/u);
  await assert.rejects(preview([item('a', { dependsOn: ['b'] })]), /Unknown dependency/u);
  const steps = Array.from({ length: 20 }, (_, index) => item(`step-${index}`));
  steps[0].reminder = { kind: 'daily', channel: 'Inbox', from: '2031-12-01', through: '2032-02-28', time: '17:00' };
  assert.equal((await preview(steps)).steps[0].reminder.occurrenceCount, 90);
  await assert.rejects(preview([...steps, item('overflow')]), /1 to 20/u);
  steps[0].reminder.through = '2032-02-29';
  await assert.rejects(preview(steps), /1 to 90/u);
});

test('accepts authority only from current host context and rejects model-supplied scope and targets', async () => {
  for (const context of [{ senderIsOwner: true }, { authenticatedOperator: { profileId: 'fictional' } }]) {
    await assert.rejects(attentionPlanPreviewToolFactory({ now })(context).execute('call', plan([item('valid')])),
      error => error.code === 'unauthenticated');
  }
  const revoked = attentionPlanPreviewToolFactory({ now })({
    assertInvocationCurrent() { throw new Error('Invocation expired'); }
  });
  await assert.rejects(revoked.execute('call', plan([item('valid')])), /Invocation expired/u);
  await assert.rejects(tool.execute('call', { ...plan([item('valid')]), topicId: 'forged' }), /unsupported field topicId/u);
  await assert.rejects(preview([item('forged', { reminder: { kind: 'none', path: 'fictional.md' } })]), /unsupported field path/u);
  const alreadyAborted = AbortSignal.abort();
  await assert.rejects(tool.execute('call', plan([item('valid')]), alreadyAborted), { name: 'AbortError' });
});
