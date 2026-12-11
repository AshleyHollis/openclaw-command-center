import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createGraphMailboxReader } from '../src/open-loops/graph-mailbox-reader.mjs';
import { createTopicMailbox } from '../src/open-loops/topic-mailbox.mjs';
import { createSupplierOutbound, reviewSupplierOutbound } from '../src/open-loops/supplier-outbound.mjs';
import { scopedMailboxReaderIdentity } from '../src/open-loops/email-reader-locator.mjs';
import { openCommandCenterMetadataService } from '../src/metadata/service.mjs';
import { projectCapacityWorkspace } from '../src/open-loops/capacity-workspace.mjs';

const topicId = 'fictional-supplier-topic';
const principalId = 'fictional-operator';
const binding = { id: 'fictional-mailbox', mailboxId: 'fictional-graph-owner', name: 'Example mailbox', principalId,
  topicIds: [topicId], accessTokenFile: 'fixture-token-source', folders: [{ id: 'Example_Folder', name: 'Example Folder' }] };
const scope = { accountBinding: binding.id, folders: [binding.folders[0].id], sinceUtc: '2026-10-01T00:00:00Z',
  beforeUtc: '2026-10-15T00:00:00Z', maxMessages: 7, batchKind: 'bounded' };
const webLink = 'https://outlook.office.com/mail/inbox/id/Fictional_message';
const message = { id: 'Fictional_message', changeKey: 'Fixture_version_1', parentFolderId: binding.folders[0].id,
  receivedDateTime: '2026-10-08T05:00:00Z', lastModifiedDateTime: '2026-10-08T05:05:00Z', subject: 'Fictional quote',
  from: { emailAddress: { address: 'supplier@example.test' } }, webLink,
  body: { contentType: 'text', content: 'Fictional quote for $82.50.' } };
const identity = { externalId: message.id, version: message.changeKey };

function fixture() {
  const events = [];
  let current = structuredClone(message);
  let account = binding.mailboxId;
  let beforeResponse = () => {};
  const reader = createGraphMailboxReader({ loadAccessToken: async () => 'demo-seven', async fetchGraph(url, options) {
    assert.equal(url.origin, 'https://graph.microsoft.com');
    assert.equal(options.method, 'GET');
    assert.equal(options.redirect, 'error');
    assert.match(options.headers.prefer, /ImmutableId/);
    assert.equal(options.headers.authorization, 'Bearer demo-seven');
    events.push(url);
    if (url.pathname === '/v1.0/me') return Response.json({ id: account });
    if (url.pathname.endsWith('/messages')) return Response.json({ value: [current,
      { ...current, id: 'Foreign', parentFolderId: 'Other_Folder' },
      { ...current, id: 'Future', receivedDateTime: '2026-10-20T00:00:00Z' }], '@odata.nextLink': 'https://example.test/never-follow' });
    await beforeResponse();
    return current ? Response.json(current) : new Response(null, { status: 404 });
  } });
  return { reader, events, replace(value) { current = value; }, account(value) { account = value; },
    before(value) { beforeResponse = value; } };
}

test('uses one approved folder and checks the actual Outlook account, exact version and safe original link', async () => {
  const graph = fixture();
  const current = () => {};
  const listed = await graph.reader.list(binding, scope, { current });
  assert.equal(listed.messages.length, 1);
  assert.equal(listed.hasMore, true);
  assert.equal(graph.events.length, 2);
  assert.equal(graph.events[1].searchParams.get('$top'), '7');
  assert.equal(graph.events[1].searchParams.get('$filter'), 'receivedDateTime ge 2026-10-01T00:00:00.000Z and receivedDateTime lt 2026-10-15T00:00:00.000Z');
  assert.equal(graph.events[1].searchParams.get('$select').includes(',body'), false);
  const exact = await graph.reader.readExact(binding, scope, identity, { current });
  assert.equal(exact.excerpt, 'Fictional quote for $82.50.');
  assert.equal(exact.webLink, webLink);
  graph.replace({ ...message, webLink: 'https://example.test/other-site' });
  assert.equal((await graph.reader.readExact(binding, scope, identity, { current })).webLink, undefined);
  graph.replace({ ...message, changeKey: 'Fixture_version_2' });
  await assert.rejects(graph.reader.readExact(binding, scope, identity, { current }), { code: 'conflict' });
  const count = graph.events.length;
  await assert.rejects(graph.reader.list(binding, { ...scope, folders: ['Other_Folder'] }, { current }), { code: 'unauthenticated' });
  assert.equal(graph.events.length, count);
  graph.account('fictional-other-physical-mailbox');
  await assert.rejects(graph.reader.list(binding, scope, { current }), { code: 'unauthenticated' });
  assert.equal(graph.events.length, count + 1);
});

test('fences scoped intake, records its exact original with one SQLite receipt and retries without duplicating a decision', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'life-topic-mailbox-'));
  const open = () => openCommandCenterMetadataService({ stateDir: dir });
  let metadata = open();
  try {
    metadata.createTopic({ topicId, paraCategory: 'project', lifecycle: 'active' });
    const graph = fixture();
    let grants = [binding];
    const mailbox = () => createTopicMailbox({ reader: graph.reader, getBindings: () => grants, metadata, topicId, principalId, current() {} });
    const exact = { scope, message: identity };
    const preview = await mailbox().review(exact);
    const record = { ...exact, reviewDigest: preview.reviewDigest, topicRevision: preview.topicRevision,
      outcome: { kind: 'quote', caseId: 'Fictional case 17', amount: 8250, deadlineAt: null } };
    graph.before(() => { grants = []; });
    await assert.rejects(mailbox().record(record), { code: 'unauthenticated' });
    graph.before(() => {});
    grants = [binding];
    graph.replace({ ...message, body: { contentType: 'text', content: 'Changed review text' } });
    await assert.rejects(mailbox().record(record), { code: 'conflict' });
    graph.replace(message);
    const saved = await mailbox().record(record);
    assert.equal(saved.state, 'decision-needed');
    const evidence = metadata.getOpenLoopObservation(saved.observationId);
    const locator = metadata.getEmailReaderLocator(scopedMailboxReaderIdentity(binding.mailboxId, message.parentFolderId, evidence.source), identity.version);
    assert.equal(locator.webLink, webLink);
    metadata.close();
    metadata = open();
    const retry = await mailbox().record(record);
    assert.equal(retry.disposition, 'duplicate');
    assert.equal(retry.loopId, saved.loopId);
    assert.deepEqual(metadata.getOpenLoop(saved.loopId).evidenceObservationIds, [saved.observationId]);
    await assert.rejects(mailbox().record({ ...record, outcome: { kind: 'activity' } }), { code: 'conflict' });
    assert.deepEqual(metadata.getOpenLoop(saved.loopId).evidenceObservationIds, [saved.observationId]);
    assert.doesNotMatch(JSON.stringify(evidence), /Fictional quote for \$82\.50/);
  } finally {
    metadata.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('keeps one confirmed appointment across Outlook retries and records conflicting timing as evidence', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'life-topic-appointment-'));
  const open = () => openCommandCenterMetadataService({ stateDir: dir });
  let metadata = open();
  try {
    metadata.createTopic({ topicId, paraCategory: 'project', lifecycle: 'active' });
    const graph = fixture();
    const mailbox = () => createTopicMailbox({ reader: graph.reader, getBindings: () => [binding], metadata, topicId, principalId, current() {} });
    const booking = { kind: 'appointment-confirmed', confirmationId: 'Fictional booking 18',
      startsAt: '2026-10-19T23:00:00Z', endsAt: '2026-10-20T00:00:00Z' };
    async function reviewMail(record, outcome) {
      graph.replace(record);
      const selected = { scope, message: { externalId: record.id, version: record.changeKey } };
      const { reviewDigest, topicRevision } = await mailbox().review(selected);
      return { ...selected, reviewDigest, topicRevision, outcome };
    }
    const slotOffered = await reviewMail({ ...message, id: 'Appointment_offer' }, { kind: 'activity' });
    const offered = await mailbox().record(slotOffered);
    assert.equal(offered.appointment, undefined);
    assert.deepEqual(metadata.listOpenLoops(), []);
    const confirmed = await reviewMail({ ...message, id: 'Appointment_confirmation', subject: 'Fictional treatment booking',
      body: { contentType: 'text', content: 'Fictional booking 18 is confirmed.' } }, booking);
    const first = await mailbox().record(confirmed);
    assert.deepEqual(first.appointment, { startsAt: '2026-10-19T23:00:00.000Z', hasConflict: false });
    metadata.close();
    metadata = open();
    assert.equal((await mailbox().record(confirmed)).disposition, 'duplicate');
    const repeat = await reviewMail({ ...message, id: 'Repeated_confirmation', subject: 'Repeated confirmation' }, { ...booking, endsAt: null });
    assert.equal((await mailbox().record(repeat)).loopId, first.loopId);
    const competingEnd = await reviewMail({ ...message, id: 'Conflicting_end' }, { ...booking, endsAt: '2026-10-20T01:00:00Z' });
    assert.equal((await mailbox().record(competingEnd)).appointment.hasConflict, true);
    const conflicting = await reviewMail({ ...message, id: 'Conflicting_start' }, { ...booking, startsAt: '2026-10-22T23:00:00Z', endsAt: null });
    const conflict = await mailbox().record(conflicting);
    assert.equal(conflict.loopId, first.loopId);
    assert.deepEqual(conflict.appointment, { startsAt: first.appointment.startsAt, hasConflict: true });
    const loops = metadata.listOpenLoops();
    assert.equal(loops.length, 1);
    assert.equal(loops[0].state, 'confirmed');
    assert.equal(loops[0].attention.reason, 'evidence-conflict');
    assert.equal(loops[0].evidenceObservationIds.length, 4);
    assert.equal(metadata.getOpenLoopObservation(first.observationId).facts.appointmentEndsAt, '2026-10-20T00:00:00.000Z');
    assert.equal(metadata.getOpenLoopObservation(conflict.observationId).facts.dueAt, '2026-10-22T23:00:00.000Z');
    const today = projectCapacityWorkspace(loops, { now: '2026-10-20T02:00:00Z', timeZone: 'Australia/Brisbane' });
    assert.equal(today.agenda.length, 1);
    assert.equal(today.agenda[0].kind, 'appointment');
    assert.equal(today.today.groups.dueToday[0].loopId, first.loopId);
    assert.deepEqual(projectCapacityWorkspace(loops, { now: '2026-10-20T15:00:00Z', timeZone: 'Australia/Brisbane' }).agenda, []);
    const correction = { schemaVersion: 1, logicalOperationId: randomUUID(), loopId: first.loopId, expectedRevision: loops[0].revision,
      decision: 'correct-date', actorId: principalId, updatedAt: '2026-10-09T10:00:00Z', rationale: 'Checked the revised fictional confirmation.' };
    assert.throws(() => metadata.recordOpenLoopDecision({ ...correction, dueDate: '2026-10-23', dueTimeZone: 'Australia/Brisbane' }),
      { code: 'open-loop-action-invalid' });
    const corrected = metadata.recordOpenLoopDecision({ ...correction, dueAt: '2026-10-22T23:00:00.000Z' });
    assert.equal(corrected.loop.loopId, first.loopId);
    assert.equal(corrected.loop.dueAt, '2026-10-22T23:00:00.000Z');
    assert.equal(corrected.loop.attention.reason, undefined);
    assert.equal(corrected.followUpIntent, undefined);
    const delayed = await reviewMail({ ...message, id: 'Delayed_confirmation' }, booking);
    const final = await mailbox().record(delayed);
    assert.equal(final.loopId, first.loopId);
    assert.deepEqual(final.appointment, { startsAt: '2026-10-22T23:00:00.000Z', hasConflict: false });
    assert.equal(metadata.listOpenLoops().length, 1);
  } finally {
    metadata.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('links reviewed Outlook evidence to a confirmed call and preserves one exact Planner appointment', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'life-link-appointment-'));
  const open = () => openCommandCenterMetadataService({ stateDir: root });
  let metadata = open();
  try {
    const topic = metadata.createTopic({ topicId, paraCategory: 'project', lifecycle: 'active' });
    const acceptedAt = '2026-10-07T01:25:00.000Z';
    const booking = { id: 'Fictional-call-18', type: 'Maintenance visit', startsAt: '2026-10-19T23:00:00.000Z',
      endsAt: '2026-10-20T00:00:00.000Z', feeCents: 2500, currency: 'AUD', disclosures: [] };
    const callDraft = { topicId, expectedTopicRevision: topic.revision, kind: 'appointment-call',
      provider: 'fictional-call-provider', mailboxBinding: 'fictional-booking-desk', recipient: message.from.emailAddress.address,
      subject: 'Fictional confirmed maintenance call', body: 'Ask for a fictional maintenance visit.',
      sendAfter: '2026-10-07T01:00:00Z', sendBefore: '2026-10-07T02:00:00Z', attachments: [],
      appointment: { requestId: 'Fictional appointment request', type: booking.type, slotFrom: booking.startsAt,
        slotTo: booking.endsAt, maxFeeCents: 2500, disclosures: [] } };
    const provider = {
      dispatch: () => assert.fail('The appointment used email dispatch'),
      reconcile: () => assert.fail('The fixture returned a current receipt'),
      callAppointment(intent, controls) {
        controls.beforeCall();
        controls.approveBooking(booking);
        return { operationId: intent.operationId, intentDigest: intent.intentDigest, provider: intent.draft.provider,
          outcome: 'appointment-booked', id: 'Fictional call receipt', version: 'Fixture-v1', caseId: 'Fictional call case',
          acceptedAt, booking };
      }
    };
    const book = draft => {
      const approved = reviewSupplierOutbound(draft, { principalId, logicalOperationId: randomUUID() });
      const calls = createSupplierOutbound({ metadata, clock: () => acceptedAt, provider });
      return calls.send({ operationId: approved.operationId, approvedDigest: approved.intentDigest, draft: approved.draft },
        { principalId, isCurrent: () => true });
    };
    const result = await book(callDraft);
    assert.equal(result.status, 'applied');
    const original = metadata.getOpenLoop(result.loopId);
    const graph = fixture();
    let grants = [binding];
    const mailbox = (owner = principalId) => createTopicMailbox({ reader: graph.reader, getBindings: () => grants,
      metadata, topicId, principalId: owner, current() {} });
    const email = { ...message, id: 'Fictional_call_confirmation', subject: 'Confirmation Fictional-call-18',
      body: { contentType: 'text', content: 'Fictional-call-18 is confirmed for the maintenance visit.' } };
    async function prepare(record, override = {}) {
      graph.replace(record);
      const selected = { scope, message: { externalId: record.id, version: record.changeKey } };
      const review = await mailbox().review(selected);
      return { review, input: { ...selected, reviewDigest: review.reviewDigest, topicRevision: review.topicRevision,
        outcome: { kind: 'appointment-confirmed', confirmationId: booking.id, startsAt: booking.startsAt, endsAt: booking.endsAt,
          existingAppointment: { loopId: original.loopId, revision: original.revision }, ...override } } };
    }
    const unrelated = await prepare({ ...email, id: 'Fictional_unrelated', subject: 'No booking reference',
      body: { contentType: 'text', content: 'A separate fictional message.' } });
    assert.equal(unrelated.review.appointments, undefined);
    await assert.rejects(mailbox().record(unrelated.input), { code: 'not-applied' });
    const extended = await prepare({ ...email, id: 'Fictional_extended', subject: 'Booking Fictional-call-18-SECOND',
      body: { contentType: 'text', content: 'Confirmation for Fictional-call-18_2, Fictional-call-18.3, Fictional-call-18é, Fictional-call-18\u0301, Fictional-call-18+TAIL or Fictional-call-18:ITEM.' } });
    assert.equal(extended.review.appointments, undefined);
    await assert.rejects(mailbox().record(extended.input), { code: 'not-applied' });
    const foreign = await prepare({ ...email, id: 'Fictional_foreign', from: { emailAddress: { address: 'other@example.test' } } });
    assert.equal(foreign.review.appointments[0].senderStatus, 'differs');
    await assert.rejects(mailbox().record(foreign.input), { code: 'not-applied' });
    const { review, input } = await prepare(email);
    assert.deepEqual(review.appointments, [{ loopId: original.loopId, title: original.title, startsAt: booking.startsAt,
      revision: original.revision, confirmationId: booking.id, provider: callDraft.provider, recipient: callDraft.recipient, senderStatus: 'matches' }]);
    const otherOwner = 'fictional-other-operator';
    grants = [{ ...binding, principalId: otherOwner }];
    const otherReview = await mailbox(otherOwner).review({ scope, message: input.message });
    assert.equal(otherReview.appointments, undefined);
    await assert.rejects(mailbox(otherOwner).record({ ...input, reviewDigest: otherReview.reviewDigest }), { code: 'conflict' });
    grants = [binding];
    graph.before(() => { grants = []; });
    await assert.rejects(mailbox().record(input), { code: 'unauthenticated' });
    graph.before(() => {});
    grants = [binding];
    assert.deepEqual(metadata.getOpenLoop(original.loopId).evidenceObservationIds, original.evidenceObservationIds);
    const [saved, retry] = await Promise.all([mailbox().record(input), mailbox().record(input)]);
    assert.equal(saved.loopId, original.loopId);
    assert.equal(retry.loopId, original.loopId);
    assert.ok([saved.disposition, retry.disposition].includes('duplicate'));
    assert.equal(saved.appointment.hasConflict, false);
    metadata.close();
    metadata = open();
    graph.replace(null);
    const readsBeforeRetry = graph.events.length;
    const reopened = await mailbox().record(input);
    assert.equal(graph.events.length, readsBeforeRetry);
    assert.equal(reopened.disposition, 'duplicate');
    assert.equal(reopened.observationId, saved.observationId);
    const storedEmail = metadata.getOpenLoopObservation(saved.observationId);
    const locator = metadata.getEmailReaderLocator(scopedMailboxReaderIdentity(binding.mailboxId, email.parentFolderId, storedEmail.source),
      email.changeKey);
    assert.equal(locator.webLink, webLink);
    const changed = await prepare({ ...email, id: 'Fictional_changed_slot' }, { startsAt: '2026-10-22T23:00:00.000Z', endsAt: null });
    await assert.rejects(mailbox().record(changed.input), { code: 'conflict' });
    graph.replace(email);
    await assert.rejects(mailbox().record({ ...input, outcome: { ...input.outcome, startsAt: '2026-10-18T23:00:00.000Z' } }),
      { code: 'conflict' });
    graph.replace({ ...email, id: 'Fictional_changed_slot' });
    const found = changed.review.appointments[0];
    const conflict = await mailbox().record({ ...changed.input,
      outcome: { ...changed.input.outcome, existingAppointment: { loopId: found.loopId, revision: found.revision } } });
    assert.deepEqual(conflict.appointment, { startsAt: booking.startsAt, hasConflict: true });
    const [only] = metadata.listOpenLoops();
    assert.equal(metadata.listOpenLoops().length, 1);
    assert.equal(only.loopId, original.loopId);
    assert.equal(only.attention.reason, 'evidence-conflict');
    assert.deepEqual([...only.evidenceObservationIds].sort(), [...original.evidenceObservationIds, saved.observationId, conflict.observationId].sort());
    assert.deepEqual(projectCapacityWorkspace([only], { now: acceptedAt }).agenda.map(entry => [entry.kind, entry.at]),
      [['appointment', booking.startsAt]]);

    const byPhone = await book({ ...callDraft, provider: 'fictional-phone-provider', recipient: '+12025550112' });
    const phoneLoop = metadata.getOpenLoop(byPhone.loopId);
    assert.notEqual(phoneLoop.loopId, only.loopId);
    const target = { loopId: phoneLoop.loopId, revision: phoneLoop.revision };
    const phoneEmail = await prepare({ ...email, id: 'Fictional_phone_confirmation',
      from: { emailAddress: { address: 'appointments@example.test' } } }, { existingAppointment: target });
    assert.equal(phoneEmail.review.appointments.find(item => item.loopId === only.loopId).senderStatus, 'differs');
    assert.equal(phoneEmail.review.appointments.find(item => item.loopId === phoneLoop.loopId).senderStatus, 'unverified');
    await assert.rejects(mailbox().record(phoneEmail.input), { code: 'not-applied' });
    const verified = await mailbox().record({ ...phoneEmail.input,
      outcome: { ...phoneEmail.input.outcome, existingAppointment: { ...target, verifiedProvider: true } } });
    assert.equal(verified.loopId, phoneLoop.loopId);
    assert.equal(metadata.getOpenLoopObservation(verified.observationId).facts.appointmentProviderVerifiedBy, principalId);
    assert.deepEqual(metadata.getOpenLoop(only.loopId), only);
    assert.equal(metadata.listOpenLoops().length, 2);
  } finally {
    metadata.close();
    await rm(root, { recursive: true, force: true });
  }
});
