import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createGraphMailboxReader } from '../src/open-loops/graph-mailbox-reader.mjs';
import { createTopicMailbox } from '../src/open-loops/topic-mailbox.mjs';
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
    return Response.json(current);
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
