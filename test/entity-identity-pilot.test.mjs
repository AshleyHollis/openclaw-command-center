import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { registerEntityHistoryBridge, registerEntityIdentityBridge } from '../src/bridge/entity-history.mjs';
import { openCommandCenterMetadataService } from '../src/metadata/service.mjs';
import { resolveCommandCenterDatabasePath } from '../src/metadata/path.mjs';
import { metadataSchemaV9Sql } from '../src/metadata/schema.mjs';
import { recordIntakeOutcome, recordIntakeSourcePlan } from '../src/open-loops/intake-accounting.mjs';
import { createEntityHistoryOwner } from '../src/sources/entity-history-owner.mjs';
import { createOutlookGraphReader } from '../src/sources/outlook-graph-reader.mjs';
import { revisionForBytes } from '../src/sources/reference.mjs';

test('the authenticated identity owner commits an exact Knowledge revision and retains a stable ID through an explicit relink', async t => {
  const stateDir = await mkdtemp(join(tmpdir(), 'fictional-entity-identity-'));
  let metadata = openCommandCenterMetadataService({ stateDir, capabilities: { notes: true } });
  t.after(async () => {
    metadata.close();
    await rm(stateDir, { recursive: true, force: true });
  });
  const hash = 'a'.repeat(64);
  const record = { type: 'company', revision: 1, hash, lifecycle: 'active' };
  const client = { connId: 'fixture', authenticatedOperatorId: 'fixture-operator',
    connect: { role: 'operator', scopes: ['operator.write'] } };
  let current = true, moveOnRead = false, revokeOnRead = false, snapshot = 1;
  let beforeStatus;
  let noteLeaseCurrent = true, closedNoteLeases = 0;
  let noteLeaseError = 'unavailable';
  const accessTokenFile = join(stateDir, 'fictional-access');
  await writeFile(accessTokenFile, 'fixture');
  let graphRequests = 0;
  const message = { id: 'fictional-immutable+/id', isDraft: false, subject: 'Fictional quote',
    sentDateTime: '2026-12-03T00:00:00Z', body: { contentType: 'text', content: 'Fictional original email' } };
  const bytes = Buffer.concat([Buffer.alloc(262_144, 23), Buffer.alloc(262_144, 74), Buffer.alloc(42_871, 116)]);
  const file = { '@odata.type': '#microsoft.graph.fileAttachment', id: 'fictional-quote+/file',
    name: 'Quote.pdf', size: bytes.length };
  let serveAttachment = () => Response.json({ ...file, contentBytes: bytes.toString('base64') });
  const route = ['v1.0', 'users', 'fictional-mailbox', 'messages', 'fictional-immutable%2B%2Fid'];
  const suggestionOriginalId = 'fictional-next-email';
  const suggestionNote = { topicId: 'fixture-topic', referenceId: 'fixture-suggestion-note', path: 'Inbox/next-email.md', observedRevision: 'note-v2' };
  let serveGraph = () => Response.json(message);
  const outlook = createOutlookGraphReader({ mailboxId: 'fictional-mailbox', accessTokenFile }, {
    request(url, options) {
      graphRequests++;
      const target = new URL(url);
      assert.equal(target.origin, 'https://graph.microsoft.com');
      const path = target.pathname.split('/').slice(1);
      assert.deepEqual(path.slice(0, route.length - 1), route.slice(0, -1));
      assert.ok([route.at(-1), suggestionOriginalId].includes(path[route.length - 1]));
      assert.equal(options.method, 'GET');
      assert.equal(options.redirect, 'error');
      assert.equal(options.headers.Prefer, 'IdType="ImmutableId", outlook.body-content-type="text"');
      assert.equal(options.headers.Authorization, 'Bearer fixture');
      if (path.length === route.length) {
        assert.equal(target.searchParams.get('$select'), 'id,isDraft,subject,sentDateTime,from,body');
        return serveGraph();
      }
      assert.equal(path[route.length], 'attachments');
      if (path.length === route.length + 1) return Response.json({ value: [file, { ...file, id: 'same-filename-different-id' }] });
      const attachmentId = decodeURIComponent(path[route.length + 1]);
      assert.ok([file.id, 'same-filename-different-id'].includes(attachmentId));
      return serveAttachment(attachmentId);
    }
  });
  let handle, readEmail, reviewEmail, listHistory, readHistory, lookupEntity, readMessenger, reviewDocument, readDocument, listSms, readSms, reviewContact;
  let previewReview;
  let smsConfig;
  const filedDocuments = new Map();
  const messengerSelector = { historyId: 'a'.repeat(64), messageId: 'cc-messenger-history-' + 'b'.repeat(64), messageRevision: 'c'.repeat(64) };
  let messengerCurrent = true;
  const originalMessenger = { position: 12, messageId: messengerSelector.messageId, messageRevision: messengerSelector.messageRevision,
    author: 'Fictional sender', timestamp: '2026-12-01T02:00:00Z', text: 'Fictional exact conversation.' };
  const messengerOriginals = new Map([[originalMessenger.messageId, originalMessenger]]);
  const owner = () => createEntityHistoryOwner({ metadata, outlook, smsConfig, async prepareMessengerMessages(input) {
    assert.equal(input.historyId, messengerSelector.historyId);
    return { messages: input.messageIds.map(id => messengerOriginals.get(id)).filter(Boolean),
      assertCurrent() { if (!messengerCurrent) throw Object.assign(new Error('fixture removed'), { code: 'messenger-history-source-changed' }); } };
  }, prepareOriginal: async (note, _assertCurrent, options) => {
    if (note.sourceKind === 'document') {
      assert.deepEqual(options, { retainContent: false });
      const file = filedDocuments.get(note.referenceId);
      if (!file || file.path !== note.path || file.topicId !== note.topicId) {
        throw Object.assign(new Error('wrong filing'), { code: 'not-found' });
      }
      return { note: { revision: file.observedRevision, verifiedBytes: true }, close() {}, assertCurrent() {
        if (file.removed) throw Object.assign(new Error('withdrawn filing'), { code: 'source-recovery' });
      } };
    }
    assert.deepEqual(note, note.referenceId === suggestionNote.referenceId ? suggestionNote
      : { topicId: 'fixture-topic', referenceId: 'fixture-note', path: 'Inbox/quote.md', observedRevision: 'note-v1' });
    return { note: { revision: note.observedRevision, text: 'Fictional email note' }, assertCurrent() {
      if (!noteLeaseCurrent) throw Object.assign(new Error('stale fixture Note lease'), { code: noteLeaseError });
    }, close() { closedNoteLeases++; } };
  } });
  async function request(_method, { actionId, payload }) {
    if (actionId === 'status') {
      await beforeStatus?.();
      return { ok: true, result: { agent: 'main', store: 'ready', scope: 'private', vault: 'fixture-vault', snapshot: String(snapshot) } };
    }
    if (actionId === 'lookup') return { ok: true, result: { hits: [{ id: 'company-a' }, { record: { id: 'company-b' } }, { id: 'company-b' }] } };
    if (moveOnRead) snapshot++;
    if (revokeOnRead) current = false;
    return { ok: true, result: { record: { ...record, id: payload.id, title: ['company-a', 'company-b'].includes(payload.id) ? 'Same fictional company' : 'Fictional ' + payload.id,
      type: payload.id === 'person-a' ? 'person' : 'company' } } };
  }
  registerEntityIdentityBridge({ registerGatewayMethod(_method, handler, options) {
    assert.equal(options.scope, 'operator.write');
    handle = handler;
  } }, { entityIdentityConfirm: (input, runtime) => owner().confirmIdentity(input, runtime) }, { mutationsAllowed: true, request });
  registerEntityHistoryBridge({ registerGatewayMethod(method, handler, options) {
    if (method === 'command-center.v1.entity-history.list') listHistory = handler;
    if (method === 'command-center.v1.entity-history.read') readHistory = handler;
    if (method === 'command-center.v1.entity-identity.lookup') lookupEntity = handler;
    if (method === 'command-center.v1.entity-identity.contact.review') reviewContact = handler;
    if (method === 'command-center.v1.entity-identity.review.preview') {
      assert.equal(options.scope, 'operator.read');
      previewReview = handler;
    }
    if (method === 'command-center.v1.entity-history.email.review') reviewEmail = handler;
    if (method === 'command-center.v1.entity-history.messenger.read') readMessenger = handler;
    if (method === 'command-center.v1.entity-history.document.review') reviewDocument = handler;
    if (method === 'command-center.v1.entity-history.document.read') readDocument = handler;
    if (method === 'command-center.v1.entity-history.sms.list') listSms = handler;
    if (method === 'command-center.v1.entity-history.sms.read') readSms = handler;
    if (method === 'command-center.v1.entity-history.email.read') {
      assert.equal(options.scope, 'operator.read');
      readEmail = handler;
    }
  } }, { entityHistoryReadEmail: (input, runtime) => owner().readEmail(input, runtime),
    entityHistoryList: runtime => owner().list(runtime), entityHistoryRead: (input, runtime) => owner().read(input, runtime),
    entityIdentityLookup: (input, runtime) => owner().lookup(input, runtime),
    async entityReviewPreview(input, runtime) {
      const preview = await owner().prepareReviewPlan({ schemaVersion: 1, ...input }, runtime);
      try {
        preview.assertCurrent();
        return { plan: preview.plan, members: preview.members };
      } finally { preview.close(); }
    },
    entityContactAssignmentReview: (input, runtime) => owner().reviewContactAssignment(input, runtime),
    entityHistoryReviewEmail: (input, runtime) => owner().reviewEmail(input, runtime),
    entityHistoryReadMessenger: (input, runtime) => owner().readMessenger(input, runtime),
    entityHistoryFiledDocument: (input, runtime, review) => owner().filedDocuments[review ? 'review' : 'read'](input, runtime),
    entityHistorySms: (input, runtime, list) => owner().sms[list ? 'list' : 'read'](input, runtime) }, request);
  const make = (logicalOperationId, recordId = 'company-a') => ({ schemaVersion: 1, action: 'establish', logicalOperationId,
    knowledge: { kind: 'company', agentId: 'main', vaultId: 'fixture-vault', recordId, revision: 1, hash } });
  async function call(params, method = handle) {
    let reply;
    await method({ client, context: {}, params, hasCurrentClientAuthority: () => current,
      respond: (ok, result, error) => { reply = ok ? result.result : error; } });
    return reply;
  }

  const input = make('establish');
  moveOnRead = true;
  assert.equal((await call(input)).code, 'conflict');
  moveOnRead = false;
  revokeOnRead = true;
  assert.equal((await call(input)).code, 'unauthenticated');
  current = true;
  revokeOnRead = false;
  const [first, second] = await Promise.all([call(input), call(make('competing'))]);
  const established = [first, second].find(result => result.entityId);
  assert.equal([first, second].filter(result => result.code === 'conflict').length, 1, JSON.stringify([first, second]));
  assert.equal(established.entityRevision, 1);
  const lookupInput = { schemaVersion: 1, query: 'Same fictional company' };
  const found = await call(lookupInput, lookupEntity);
  assert.deepEqual(found.candidates.map(({ label, knowledge, entityId }) => [label, knowledge.recordId, knowledge.revision, entityId]),
    [['Same fictional company', 'company-a', 1, established.entityId], ['Same fictional company', 'company-b', 1, null]]);
  moveOnRead = true;
  assert.equal((await call(lookupInput, lookupEntity)).code, 'conflict');
  moveOnRead = false;
  const applied = first.entityId ? input : make('competing');
  const relink = { ...make('relink', 'replacement'), action: 'relink', entityId: established.entityId, expectedRevision: 1 };
  assert.deepEqual(await call(relink), { ...established, entityRevision: 2 });
  const afterRelink = await call(lookupInput, lookupEntity);
  assert.deepEqual(afterRelink.candidates.map(({ knowledge, entityId, previouslyLinked }) => [knowledge.recordId, entityId, previouslyLinked]),
    [['company-a', null, true], ['company-b', null, undefined]]);
  const duplicate = make('duplicate-historical-record');
  assert.equal((await call(duplicate)).code, 'conflict');
  assert.equal(metadata.getOperation(duplicate.logicalOperationId), null);
  assert.equal((await call({ ...relink, logicalOperationId: 'stale', knowledge: { ...relink.knowledge, recordId: 'other' } })).code, 'conflict');

  metadata.close();
  metadata = openCommandCenterMetadataService({ stateDir, capabilities: { notes: true } });
  assert.deepEqual(await call(applied), established);
  const personInput = make('establish-person', 'person-a');
  personInput.knowledge.kind = 'person';
  const person = await call(personInput);
  const affiliation = { schemaVersion: 1, action: 'affiliate', logicalOperationId: 'employment',
    affiliationId: null, expectedRevision: null, personId: person.entityId, personRevision: 1,
    companyId: established.entityId, companyRevision: 2, relationship: 'employment', from: null, until: null };
  const relation = await call(affiliation);
  assert.equal(relation.from, null);
  assert.equal(relation.affiliationRevision, 1);
  assert.deepEqual(await call(affiliation), relation);
  assert.equal((await call({ ...affiliation, logicalOperationId: 'duplicate-employment' })).code, 'conflict');
  assert.equal((await call({ ...affiliation, logicalOperationId: 'stale-company', companyRevision: 1 })).code, 'conflict');
  const changed = await call({ ...affiliation, logicalOperationId: 'ended-employment',
    affiliationId: relation.affiliationId, expectedRevision: 1, until: '2026-12-03' });
  assert.equal(changed.affiliationId, relation.affiliationId);
  assert.equal(changed.affiliationRevision, 2);
  assert.equal(changed.until, '2026-12-03');
  const personHistory = await call({ schemaVersion: 1, entityId: person.entityId }, readHistory);
  const [confirmedAffiliation] = personHistory.identityDetails.relationships;
  assert.equal(confirmedAffiliation.label, 'Fictional replacement');
  assert.equal(confirmedAffiliation.personRevision, 1);
  assert.equal(confirmedAffiliation.companyRevision, 2);
  assert.equal(confirmedAffiliation.companyLabel, confirmedAffiliation.label);
  assert.equal(confirmedAffiliation.until, '2026-12-03');
  assert.equal(confirmedAffiliation.revision, 2);
  assert.equal((await call({ ...affiliation, logicalOperationId: 'invalid-date', from: '2026-02-31' })).code, 'invalid-request');
  metadata.createTopic({ topicId: 'fixture-topic', name: 'Fixture Topic', paraCategory: 'project', lifecycle: 'active' });
  const source = { schemaVersion: 1, sourceKind: 'email', sourceExternalId: 'fictional-email', sourceVersion: 'email-v1' };
  const at = '2026-12-03T00:00:00.000Z';
  recordIntakeSourcePlan(metadata, { ...source, checkpoint: 'fictional-page', observedAt: at, processorVersion: 'fictional-v1',
    retainedNoteRevision: 'note-v1', acceptedExtraction: { schemaVersion: 1, proposedTopic: 'Fixture Topic',
      notePath: 'Inbox/quote.md', knowledgeMarkdown: 'Fictional email note', obligations: [] },
    outcomes: [{ outcomeId: 'retained', kind: 'information' }] });
  metadata.createSourceReference({ version: 1, referenceId: 'fixture-folder', topicId: 'fixture-topic',
    sourceSystem: 'obsidian', sourceKind: 'note_folder', externalSourceId: '/fictional', observedRevision: null });
  metadata.createSourceReference({ version: 1, referenceId: 'fixture-note', topicId: 'fixture-topic',
    sourceSystem: 'obsidian', sourceKind: 'note', externalSourceId: '/fictional/Inbox/quote.md', observedRevision: 'note-v1' });
  recordIntakeOutcome(metadata, { ...source, outcomeId: 'retained', kind: 'information', status: 'quiet', summary: 'Fixture note',
    topicId: 'fixture-topic', sourceReferenceId: 'fixture-note', sourcePath: 'Inbox/quote.md', sourceReferenceVersion: 'note-v1', recordedAt: at });
  const selectedNote = { schemaVersion: 1, topicId: 'fixture-topic', referenceId: 'fixture-note', path: 'Inbox/quote.md', observedRevision: 'note-v1' };
  const evidence = { sourceExternalId: source.sourceExternalId, sourceVersion: source.sourceVersion, noteRevision: 'note-v1', outcomeId: 'retained' };
  assert.deepEqual(await call(selectedNote, reviewEmail), { evidence });
  assert.deepEqual(await call({ ...selectedNote, observedRevision: 'older' }, reviewEmail), { evidence: null });
  assert.deepEqual(await call({ ...selectedNote, topicId: 'other' }, reviewEmail), { evidence: null });
  assert.equal(graphRequests, 0);
  const sender = { schemaVersion: 1, action: 'email-sender', logicalOperationId: 'email-sender',
    sourceExternalId: 'fictional-email', sourceVersion: 'email-v1', outcomeId: 'retained', noteRevision: 'note-v1',
    entityId: person.entityId, entityRevision: 1, expectedRevision: null };
  assert.equal((await call({ ...sender, sourceVersion: 'other-email-v1' })).code, 'conflict');
  const previouslyClosed = closedNoteLeases;
  noteLeaseCurrent = false;
  assert.equal((await call(sender)).code, 'unavailable');
  assert.equal(metadata.getOperation('email-sender'), null);
  assert.equal(closedNoteLeases, previouslyClosed + 1);
  noteLeaseCurrent = true;
  const linkedSender = await call(sender);
  assert.deepEqual(linkedSender, { associationRevision: 1, entityId: person.entityId });
  assert.deepEqual(await call(sender), linkedSender);
  const original = { schemaVersion: 1, entityId: person.entityId, sourceExternalId: source.sourceExternalId, sourceVersion: source.sourceVersion };
  assert.deepEqual(await call(original, readEmail), { retainedNote: { text: 'Fictional email note' } });
  const readback = { ...original, includeOriginal: true };
  const retainedOnly = { retainedNote: { text: 'Fictional email note' }, original: { status: 'unavailable' } };
  assert.deepEqual(await call(readback, readEmail), retainedOnly);
  const senderHistory = await call({ schemaVersion: 1, entityId: person.entityId }, readHistory);
  assert.deepEqual(senderHistory.coverage.find(entry => entry.source === 'email'), {
    source: 'email', scope: 'confirmed-links', visibleCount: 1, from: null, through: null
  });
  const location = { sourceExternalId: source.sourceExternalId, sourceVersion: source.sourceVersion,
    status: 'available', webLink: 'https://outlook.office.com/mail/archive/id/fictional-moved-id',
    graph: { mailboxId: 'fictional-mailbox', immutableMessageId: message.id } };
  const recordLocation = (messageId, second, changes = {}) => metadata.recordEmailReaderLocator({
    ...location, messageId, observedAt: `2026-12-03T00:00:${second}.000Z`, ...changes
  });
  recordLocation('fictional-legacy-id', '01', { graph: undefined });
  assert.deepEqual(await call(readback, readEmail), retainedOnly);
  assert.equal(graphRequests, 0);
  const sentDate = '2026-12-03';
  const datedGraph = { ...location.graph, sentDay: sentDate };
  assert.throws(() => recordLocation('fictional-default-id', '02', { graph: { ...datedGraph, sentDay: '2026-02-31' } }),
    { code: 'invalid-value' });
  recordLocation('fictional-default-id', '02', { graph: datedGraph });
  assert.throws(() => recordLocation('fictional-default-id', '03', { graph: { ...datedGraph, sentDay: '2026-12-04' } }),
    { code: 'conflict' });
  assert.throws(() => recordLocation('fictional-default-id', '03', { graph: { ...location.graph, mailboxId: 'another-mailbox' } }),
    { code: 'conflict' });
  const available = { ...retainedOnly, original: { status: 'available', subject: message.subject,
    sentAt: '2026-12-03T00:00:00.000Z', text: message.body.content } };
  assert.deepEqual(await call(readback, readEmail), available);
  recordLocation('fictional-missing-id', '03', { status: 'unavailable', graph: undefined, webLink: undefined });
  assert.deepEqual(await call(readback, readEmail), retainedOnly);
  const duringOutage = await call({ schemaVersion: 1, entityId: person.entityId, filter: { since: sentDate } }, readHistory);
  assert.deepEqual(duringOutage.rows.map(({ kind, date }) => ({ kind, date })), [{ kind: 'message', date: sentDate }]);
  assert.deepEqual(duringOutage.coverage.find(entry => entry.source === 'email'), {
    source: 'email', scope: 'confirmed-links', visibleCount: 1, from: sentDate, through: sentDate
  });
  assert.deepEqual((await call({ schemaVersion: 1, entityId: person.entityId, filter: { until: '2026-12-02' } }, readHistory)).rows, []);
  assert.throws(() => recordLocation('fictional-replacement-id', '04', { graph: { ...location.graph, immutableMessageId: 'fictional-wrong-message' } }),
    { code: 'conflict' });
  assert.throws(() => recordLocation('fictional-unverified-id', '04', { graph: undefined }), { code: 'conflict' });
  recordLocation('fictional-moved-id', '04');
  assert.deepEqual(await call(readback, readEmail), available);
  const reviewEmailContact = { schemaVersion: 1, entityId: person.entityId, evidence: { sourceKind: 'email', ...evidence } };
  // The move supplied no day. The previously verified date still binds the original.
  serveGraph = () => Response.json({ ...message, sentDateTime: '2026-12-02T23:59:59Z',
    from: { emailAddress: { address: 'Fixture.Sales@Example.Test' } } });
  assert.equal((await call(reviewEmailContact, reviewContact)).code, 'not-found');
  assert.deepEqual(await call(readback, readEmail), retainedOnly);
  assert.equal(metadata.getEmailReaderLocator(source.sourceExternalId, source.sourceVersion).graph.sentDay, sentDate);
  serveGraph = () => Response.json({ ...message, from: { emailAddress: { address: 'Fixture.Sales@Example.Test' } } });
  const emailContact = await call(reviewEmailContact, reviewContact);
  assert.equal(emailContact.contact.value, 'Fixture.Sales@example.test');
  assert.equal(emailContact.contact.role, 'sender');
  assert.deepEqual(emailContact.assignments, []);
  const emailAssignment = { ...reviewEmailContact, action: 'contact-assignment', logicalOperationId: 'fictional-email-assignment',
    entityRevision: emailContact.entityRevision, assignmentId: null, expectedRevision: null,
    evidenceRevision: emailContact.contact.evidenceRevision, from: '2026-12-01', until: null };
  serveGraph = () => Response.json({ ...message, from: { emailAddress: { address: 'Different@example.test' } } });
  assert.equal((await call(emailAssignment)).code, 'conflict');
  assert.equal(metadata.getOperation(emailAssignment.logicalOperationId), null);
  serveGraph = () => Response.json({ ...message, from: { emailAddress: { address: 'Fixture.Sales@Example.Test' } } });
  assert.equal((await call({ ...emailAssignment, from: '2026-12-04' })).code, 'conflict');
  serveGraph = () => Response.json({ ...message, sentDateTime: '2026-12-02T23:59:59Z',
    from: { emailAddress: { address: 'Fixture.Sales@Example.Test' } } });
  assert.equal((await call(emailAssignment)).code, 'not-found');
  assert.equal(metadata.getOperation(emailAssignment.logicalOperationId), null);
  serveGraph = () => Response.json({ ...message, from: { emailAddress: { address: 'Fixture.Sales@Example.Test' } } });
  const emailContactReceipt = await call(emailAssignment);
  assert.equal(emailContactReceipt.assignmentRevision, 1);
  assert.deepEqual(await call(emailAssignment), emailContactReceipt);
  assert.equal(metadata.getEmailSenderAssociation(evidence).revision, 1);
  assert.deepEqual((await call(reviewEmailContact, reviewContact)).assignments, [{
    assignmentId: emailContactReceipt.assignmentId, revision: 1, from: '2026-12-01', until: null
  }]);
  const suggestionSource = { ...source, sourceExternalId: 'fictional-next-email' };
  metadata.createSourceReference({ version: 1, referenceId: suggestionNote.referenceId, topicId: suggestionNote.topicId,
    sourceSystem: 'obsidian', sourceKind: 'note', externalSourceId: '/fictional/' + suggestionNote.path,
    observedRevision: suggestionNote.observedRevision });
  recordIntakeSourcePlan(metadata, { ...suggestionSource, checkpoint: 'fictional-next', observedAt: at, processorVersion: 'fictional-v1',
    retainedNoteRevision: suggestionNote.observedRevision, acceptedExtraction: { schemaVersion: 1, proposedTopic: 'Fixture Topic',
      notePath: suggestionNote.path, knowledgeMarkdown: 'Fictional next email', obligations: [] },
    outcomes: [{ outcomeId: 'retained', kind: 'information' }] });
  recordIntakeOutcome(metadata, { ...suggestionSource, outcomeId: 'retained', kind: 'information', status: 'quiet',
    summary: 'Fictional next email', topicId: suggestionNote.topicId, sourceReferenceId: suggestionNote.referenceId,
    sourcePath: suggestionNote.path, sourceReferenceVersion: suggestionNote.observedRevision, recordedAt: at });
  metadata.recordEmailReaderLocator({ ...location, sourceExternalId: suggestionSource.sourceExternalId, messageId: suggestionOriginalId,
    graph: { ...datedGraph, immutableMessageId: suggestionOriginalId }, observedAt: at });
  const suggestionReview = { schemaVersion: 1, ...suggestionNote, includeOriginal: true };
  const nextMessage = { ...message, id: suggestionOriginalId, from: { emailAddress: { address: 'Fixture.Sales@example.test' } } };
  serveGraph = () => Response.json(nextMessage);
  const suggested = await call(suggestionReview, reviewEmail);
  assert.deepEqual(suggested.senderSuggestion, { entityId: person.entityId, entityRevision: person.entityRevision });
  assert.equal(suggested.sender, null);
  assert.equal(metadata.getEmailSenderAssociation(suggestionSource), null);
  serveGraph = () => Response.json({ ...nextMessage, sentDateTime: '2026-11-30T23:59:59Z' });
  assert.equal((await call(suggestionReview, reviewEmail)).senderSuggestion, undefined);
  serveGraph = () => Response.json({ ...message, from: { emailAddress: { address: 'Fixture.Sales@Example.Test' } } });
  assert.equal((await call({ ...reviewEmailContact, evidence: { ...reviewEmailContact.evidence, scope: 'caller-supplied' } }, reviewContact)).code, 'invalid-request');
  const companyContact = await call({ ...reviewEmailContact, entityId: established.entityId }, reviewContact);
  assert.deepEqual(companyContact.assignments, []);
  const competingCompany = await call({ ...emailAssignment, entityId: established.entityId, entityRevision: 2, logicalOperationId: 'other-email-holder' });
  assert.equal(competingCompany.assignmentRevision, 1);
  assert.equal(metadata.getEmailSenderAssociation(evidence).entityId, person.entityId);
  serveGraph = () => Response.json(nextMessage);
  assert.equal((await call(suggestionReview, reviewEmail)).senderSuggestion, undefined, 'conflicting holders require an explicit selection');
  serveGraph = () => new Response(null, { status: 404 });
  assert.equal((await call(suggestionReview, reviewEmail)).senderSuggestion, undefined);
  serveGraph = () => Response.json({ ...message, id: 'fictional-wrong-message' });
  assert.deepEqual(await call(readback, readEmail), retainedOnly);
  serveGraph = () => new Response(null, { status: 404 });
  assert.deepEqual(await call(readback, readEmail), retainedOnly);
  serveGraph = () => new Response('x'.repeat(400 * 1024));
  assert.deepEqual(await call(readback, readEmail), retainedOnly);
  const unicodeText = 'Fictional Caf\u00e9 quote';
  const unicodeJson = Buffer.from(JSON.stringify({ ...message, body: { ...message.body, content: unicodeText } }));
  const unicodeOffset = unicodeJson.indexOf(Buffer.from('\u00e9'));
  assert.ok(unicodeOffset >= 0);
  serveGraph = () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(unicodeJson.subarray(0, unicodeOffset + 1));
      controller.enqueue(unicodeJson.subarray(unicodeOffset + 1));
      controller.close();
    }
  }));
  assert.equal((await call(readback, readEmail)).original.text, unicodeText);
  const malformedJson = Buffer.from(unicodeJson);
  malformedJson[unicodeOffset + 1] = 0x28;
  serveGraph = () => new Response(malformedJson);
  assert.deepEqual(await call(readback, readEmail), retainedOnly);
  serveGraph = () => {
    recordLocation('fictional-new-move', '05');
    return Response.json(message);
  };
  assert.deepEqual(await call(readback, readEmail), retainedOnly);
  serveGraph = () => {
    current = false;
    return Response.json(message);
  };
  assert.equal((await call(readback, readEmail)).code, 'unauthenticated');
  current = true;
  serveGraph = () => Response.json(message);
  const candidates = await call({ ...original, includeAttachments: true }, readEmail);
  assert.deepEqual(candidates.attachments.files.map(candidate => candidate.attachmentId), [file.id, 'same-filename-different-id']);
  const preview = await call({ ...original, attachmentId: file.id }, readEmail);
  const reviewed = await call({ ...selectedNote, includeOriginal: true }, reviewEmail);
  assert.equal(reviewed.original.subject, message.subject);
  assert.equal(reviewed.attachments.files[0].attachmentId, file.id);
  assert.deepEqual(reviewed.sender, { entityId: person.entityId, revision: 1 });
  assert.deepEqual(await call({ ...selectedNote, attachmentId: file.id }, reviewEmail),
    { evidence, attachment: preview.attachment, quote: null });
  assert.equal(preview.attachment.revision, revisionForBytes(bytes));
  assert.equal(preview.noteRevision, sender.noteRevision);
  assert.equal(preview.outcomeId, sender.outcomeId);
  const quote = { schemaVersion: 1, action: 'quote-issuer', logicalOperationId: 'quote-issuer', quoteId: null, expectedRevision: null,
    entityId: established.entityId, entityRevision: 2, sourceExternalId: original.sourceExternalId, sourceVersion: original.sourceVersion,
    outcomeId: preview.outcomeId, noteRevision: preview.noteRevision, attachmentId: file.id,
    attachmentRevision: preview.attachment.revision, quoteDate: '2026-12-02' };
  assert.equal((await call({ ...quote, entityId: person.entityId, entityRevision: 1 })).code, 'conflict');
  assert.equal((await call({ ...quote, attachmentRevision: 'sha256:' + 'a'.repeat(64) })).code, 'conflict');
  serveAttachment = () => {
    current = false;
    return Response.json({ ...file, contentBytes: bytes.toString('base64') });
  };
  assert.equal((await call(quote)).code, 'unauthenticated');
  assert.equal(metadata.getOperation(quote.logicalOperationId), null);
  current = true;
  serveAttachment = () => Response.json({ ...file, contentBytes: bytes.toString('base64') });
  const issued = await call(quote);
  assert.equal(issued.quoteRevision, 1);
  assert.deepEqual((await call({ ...selectedNote, attachmentId: file.id }, reviewEmail)).quote,
    { entityId: established.entityId, quoteId: issued.quoteId, revision: 1, quoteDate: quote.quoteDate });
  assert.deepEqual(await call(quote), issued);
  assert.equal((await call({ ...quote, logicalOperationId: 'duplicate-quote' })).code, 'conflict');
  assert.equal((await call({ ...quote, quoteDate: null })).code, 'conflict');
  const quoteRead = { schemaVersion: 1, entityId: established.entityId, quoteId: issued.quoteId };
  const catalogue = await call({ schemaVersion: 1 }, listHistory);
  assert.equal(catalogue.configured, true);
  assert.ok(catalogue.entities.some(item => item.label === 'Fictional replacement' && item.entityId === established.entityId));
  const historyInput = { schemaVersion: 1, entityId: established.entityId };
  const history = await call(historyInput, readHistory);
  const businessEmail = { entityId: established.entityId, quoteId: issued.quoteId, quoteRevision: 1, quoteContext: true };
  assert.deepEqual(history.coverage.find(entry => entry.source === 'email'), {
    source: 'email', scope: 'confirmed-links', visibleCount: 2, from: quote.quoteDate, through: sentDate
  });
  assert.deepEqual(history.rows.map(({ kind, date, email }) => ({ kind, date, email })), [{
    kind: 'message', date: sentDate, email: businessEmail
  }, {
    kind: 'quote', date: '2026-12-02', email: { entityId: established.entityId, quoteId: issued.quoteId, quoteRevision: 1 }
  }]);
  assert.deepEqual((await call({ ...historyInput, filter: { source: 'email', kind: 'message', since: sentDate } }, readHistory)).rows, [history.rows[0]]);
  const businessRead = { schemaVersion: 1, ...businessEmail, includeOriginal: true };
  assert.deepEqual(await call(businessRead, readEmail), available);
  assert.equal((await call({ ...businessRead, includeOriginal: false, byteOffset: 0 }, readEmail)).code, 'invalid-request');
  assert.equal((await call({ ...businessRead, entityId: person.entityId }, readEmail)).code, 'not-found');
  assert.equal(metadata.getEmailSenderAssociation(evidence).entityId, person.entityId);
  assert.deepEqual((await call({ ...historyInput, entityId: person.entityId }, readHistory)).rows.map(({ kind, date }) => ({ kind, date })),
    [{ kind: 'message', date: sentDate }]);
  noteLeaseCurrent = false;
  noteLeaseError = 'source-recovery';
  const hiddenQuoteHistory = await call(historyInput, readHistory);
  assert.deepEqual(hiddenQuoteHistory.rows, []);
  assert.deepEqual(hiddenQuoteHistory.coverage.find(entry => entry.source === 'email'), {
    source: 'email', scope: 'unknown', reason: 'source-unavailable'
  });
  const filteredHiddenQuote = await call({ ...historyInput, filter: { source: 'email', kind: 'quote', since: quote.quoteDate } }, readHistory);
  assert.deepEqual(filteredHiddenQuote.coverage, [
    { source: 'email', scope: 'confirmed-links', visibleCount: 0, from: null, through: null }
  ]);
  noteLeaseCurrent = true;
  noteLeaseError = 'unavailable';
  serveGraph = () => Response.json({ ...message, id: 'fictional-wrong-message' });
  assert.deepEqual(await call(businessRead, readEmail), retainedOnly);
  serveGraph = () => Response.json(message);
  const quoteContext = await call({ ...quoteRead, includeOriginal: true }, readEmail);
  assert.equal(quoteContext.original.text, message.body.content);
  assert.equal(quoteContext.quote.date, quote.quoteDate);
  assert.equal((await call({ ...quoteRead, entityId: person.entityId }, readEmail)).code, 'not-found');
  let offset = 0;
  const pages = [];
  while (offset < bytes.length) {
    const { attachment } = await call({ ...quoteRead, byteOffset: offset }, readEmail);
    assert.equal(attachment.status, 'available');
    assert.equal(attachment.revision, quote.attachmentRevision);
    assert.equal(attachment.byteOffset, offset);
    assert.ok(attachment.nextOffset > offset);
    pages.push(Buffer.from(attachment.contentBase64, 'base64'));
    offset = attachment.nextOffset;
  }
  assert.deepEqual(Buffer.concat(pages), bytes);
  serveAttachment = () => Response.json({ ...file, id: 'same-filename-different-id', contentBytes: bytes.toString('base64') });
  assert.deepEqual(await call({ ...quoteRead, byteOffset: 0 }, readEmail), { attachment: { status: 'unavailable' } });
  serveAttachment = () => Response.json({ ...file, contentBytes: Buffer.alloc(bytes.length, 2).toString('base64') });
  assert.deepEqual(await call({ ...quoteRead, byteOffset: 0 }, readEmail), { attachment: { status: 'unavailable' } });
  assert.deepEqual((await call(quoteRead, readEmail)).retainedNote, retainedOnly.retainedNote);
  assert.deepEqual(await call(quote), issued);
  serveAttachment = () => Response.json({ ...file, contentBytes: bytes.toString('base64') });
  const nextCompany = await call(make('establish-company-b', 'company-b'));
  const correctedQuote = await call({ ...quote, logicalOperationId: 'correct-quote-issuer', quoteId: issued.quoteId,
    expectedRevision: 1, entityId: nextCompany.entityId, entityRevision: 1 });
  assert.equal(correctedQuote.quoteId, issued.quoteId);
  assert.equal(correctedQuote.quoteRevision, 2);
  assert.equal((await call(quoteRead, readEmail)).code, 'not-found');
  assert.equal((await call(businessRead, readEmail)).code, 'not-found');
  assert.deepEqual((await call(historyInput, readHistory)).rows, []);
  assert.deepEqual((await call({ ...historyInput, entityId: nextCompany.entityId }, readHistory)).rows.map(row => row.email), [
    { ...businessEmail, entityId: nextCompany.entityId, quoteRevision: 2 },
    { entityId: nextCompany.entityId, quoteId: issued.quoteId, quoteRevision: 2 }
  ]);
  assert.equal((await call({ ...quoteRead, entityId: nextCompany.entityId, quoteRevision: 1 }, readEmail)).code, 'not-found');
  metadata.close();
  metadata = openCommandCenterMetadataService({ stateDir, capabilities: { notes: true } });
  assert.deepEqual(await call(quote), issued);
  assert.deepEqual((await call({ ...quoteRead, entityId: nextCompany.entityId }, readEmail)).quote,
    { quoteId: issued.quoteId, quoteRevision: 2, date: quote.quoteDate });
  assert.equal((await call({ ...original, sourceVersion: 'another-version' }, readEmail)).code, 'not-found');
  assert.equal((await call({ ...original, outcomeId: 'retained' }, readEmail)).code, 'invalid-request');
  assert.equal((await call({ ...original, entityId: established.entityId }, readEmail)).code, 'not-found');
  record.revision = 2;
  assert.equal((await call(original, readEmail)).code, 'not-found');
  record.revision = 1;
  moveOnRead = true;
  assert.equal((await call(original, readEmail)).code, 'conflict');
  moveOnRead = false;
  noteLeaseCurrent = false;
  assert.equal((await call(original, readEmail)).code, 'unavailable');
  noteLeaseCurrent = true;
  assert.equal((await call({ ...sender, logicalOperationId: 'stale-sender' })).code, 'conflict');
  const correctedSender = await call({ ...sender, logicalOperationId: 'corrected-sender',
    entityId: established.entityId, entityRevision: 2, expectedRevision: 1 });
  assert.deepEqual(correctedSender, { associationRevision: 2, entityId: established.entityId });
  assert.equal((await call(original, readEmail)).code, 'not-found');
  assert.deepEqual(await call({ ...original, entityId: established.entityId }, readEmail), { retainedNote: { text: 'Fictional email note' } });
  const secondSource = { ...source, sourceVersion: 'second-source-version' };
  recordIntakeSourcePlan(metadata, { ...secondSource, checkpoint: 'fictional-page', observedAt: at, processorVersion: 'fictional-v1',
    retainedNoteRevision: 'note-v1', acceptedExtraction: { schemaVersion: 1, proposedTopic: 'Fixture Topic',
      notePath: 'Inbox/quote.md', knowledgeMarkdown: 'Fictional email note', obligations: [] },
    outcomes: [{ outcomeId: 'retained', kind: 'information' }] });
  recordIntakeOutcome(metadata, { ...secondSource, outcomeId: 'retained', kind: 'information', status: 'quiet', summary: 'Fixture note',
    topicId: 'fixture-topic', sourceReferenceId: 'fixture-note', sourcePath: 'Inbox/quote.md', sourceReferenceVersion: 'note-v1', recordedAt: at });
  assert.deepEqual(await call(selectedNote, reviewEmail), { evidence: null });
  const linkSender = { schemaVersion: 1, action: 'messenger-sender', logicalOperationId: 'confirm-messenger',
    entityId: person.entityId, entityRevision: person.entityRevision, expectedRevision: null, ...messengerSelector };
  assert.equal((await call({ ...linkSender, messageRevision: 'd'.repeat(64) })).code, 'not-found');
  const linkedMessage = await call(linkSender);
  assert.deepEqual(linkedMessage, { entityId: person.entityId, associationRevision: 1 });
  assert.deepEqual(await call(linkSender), linkedMessage);
  const messengerHistoryInput = { schemaVersion: 1, entityId: person.entityId };
  const messengerHistory = await call(messengerHistoryInput, readHistory);
  assert.equal(messengerHistory.rows.length, 1);
  const [messageRow] = messengerHistory.rows;
  assert.equal(messageRow.date, '2026-12-01');
  assert.deepEqual(messengerHistory.coverage[0], { source: 'messenger', visibleCount: 1, scope: 'confirmed-links',
    from: '2026-12-01', through: '2026-12-01' });
  assert.deepEqual((await call({ ...messengerHistoryInput, filter: { since: '2026-12-02' } }, readHistory)).rows, []);
  const quotesOnly = await call({ ...messengerHistoryInput, filter: { kind: 'quote' } }, readHistory);
  assert.deepEqual(quotesOnly.coverage.find(entry => entry.source === 'messenger'), {
    source: 'messenger', scope: 'confirmed-links', visibleCount: 0, from: null, through: null
  });
  const messengerRead = { schemaVersion: 1, ...messageRow.messenger };
  assert.deepEqual(await call(messengerRead, readMessenger), { author: originalMessenger.author,
    timestamp: originalMessenger.timestamp, text: originalMessenger.text, position: originalMessenger.position });
  const correctedMessage = await call({ ...linkSender, logicalOperationId: 'correct-messenger-sender', expectedRevision: 1,
    entityId: established.entityId, entityRevision: 2 });
  assert.equal(correctedMessage.associationRevision, 2);
  assert.equal((await call(messengerRead, readMessenger)).code, 'not-found');
  messengerCurrent = false;
  const unavailableHistory = await call({ schemaVersion: 1, entityId: established.entityId }, readHistory);
  assert.deepEqual(unavailableHistory.coverage[0], {
    source: 'messenger', scope: 'unknown', reason: 'source-unavailable'
  });
  assert.equal(unavailableHistory.rows.some(row => row.messenger), false);
  const filteredUnavailableMessenger = await call({ schemaVersion: 1, entityId: established.entityId,
    filter: { source: 'messenger', since: '2026-12-01', until: '2026-12-01' } }, readHistory);
  assert.deepEqual(filteredUnavailableMessenger.rows, []);
  assert.deepEqual(filteredUnavailableMessenger.coverage, [
    { source: 'messenger', scope: 'confirmed-links', visibleCount: 0, from: null, through: null }
  ]);
  const documentRevision = 'sha256:' + 'b'.repeat(64);
  for (const [index, kind] of ['quote', 'invoice', 'receipt'].entries()) {
    const file = { topicId: 'fixture-topic', referenceId: 'filed-' + kind, path: kind + '.pdf', observedRevision: documentRevision };
    filedDocuments.set(file.referenceId, file);
    metadata.createSourceReference({ version: 1, referenceId: file.referenceId, topicId: file.topicId,
      sourceSystem: 'obsidian', sourceKind: 'document', externalSourceId: '/fictional/' + file.path, observedRevision: documentRevision });
    const review = await call({ schemaVersion: 1, ...file }, reviewDocument);
    assert.deepEqual(review.document, { ...file, sourceKind: 'document' });
    assert.equal(review.association, null);
    const confirm = { schemaVersion: 1, action: 'filed-document-issuer', logicalOperationId: 'link-filed-' + kind, ...file,
      entityId: established.entityId, entityRevision: 2, expectedRevision: null, documentKind: kind, documentDate: '2026-12-0' + (index + 1) };
    const saved = await call(confirm);
    assert.deepEqual(saved, { referenceId: file.referenceId, entityId: established.entityId, associationRevision: 1 });
    assert.deepEqual(await call(confirm), saved);
    assert.deepEqual(await call({ schemaVersion: 1, ...saved }, readDocument), { document: review.document });
    assert.equal((await call({ schemaVersion: 1, ...saved, entityId: person.entityId }, readDocument)).code, 'not-found');
  }
  const withDocuments = await call({ schemaVersion: 1, entityId: established.entityId }, readHistory);
  assert.deepEqual(withDocuments.rows.filter(row => row.filedDocument).map(row => row.kind), ['receipt', 'invoice', 'quote']);
  assert.deepEqual(withDocuments.coverage[1], { source: 'filed-documents', visibleCount: 3, from: '2026-12-01', through: '2026-12-03', scope: 'confirmed-links' });
  const mergeSelection = { schemaVersion: 1, action: 'preview-merge',
    survivor: { entityId: nextCompany.entityId, entityRevision: 1, topologyRevision: 0 },
    absorbed: { entityId: established.entityId, entityRevision: 2, topologyRevision: 0 } };
  serveGraph = () => Response.json({ ...message, from: { emailAddress: { address: 'Fixture.Sales@Example.Test' } } });
  assert.equal((await call(mergeSelection, previewReview)).code, 'unavailable');
  messengerCurrent = true;
  const mergePreview = await call(mergeSelection, previewReview);
  assert.ok(mergePreview.plan, JSON.stringify(mergePreview));
  assert.deepEqual(mergePreview.members.map(member => member.entityId), [nextCompany.entityId, established.entityId]);
  assert.deepEqual(mergePreview.plan.effects.map(({ target }) => [target.kind, target.role].join('/')).sort(),
    ['affiliation/company', 'contact-assignment/sender', 'source-role/document-issuer', 'source-role/document-issuer',
      'source-role/document-issuer', 'source-role/document-issuer', 'source-role/sender', 'source-role/sender']);
  assert.deepEqual(await call(mergeSelection, previewReview), mergePreview);
  noteLeaseCurrent = false;
  assert.equal((await call(mergeSelection, previewReview)).code, 'unavailable');
  noteLeaseCurrent = true;
  assert.equal((await call({ ...mergeSelection, absorbed: { ...mergeSelection.absorbed, entityRevision: 1 } }, previewReview)).code, 'conflict');
  filedDocuments.get('filed-invoice').removed = true;
  assert.equal((await call(mergeSelection, previewReview)).code, 'unavailable');
  const hiddenInvoice = await call({ ...historyInput, filter: { source: 'filed-documents', kind: 'invoice' } }, readHistory);
  assert.deepEqual(hiddenInvoice.rows, []);
  assert.deepEqual(hiddenInvoice.coverage, [
    { source: 'filed-documents', scope: 'confirmed-links', visibleCount: 0, from: null, through: null }
  ]);
  const remainingFilings = await call({ ...historyInput, filter: { source: 'filed-documents' } }, readHistory);
  assert.deepEqual(remainingFilings.rows.map(row => row.kind), ['receipt', 'quote']);
  assert.deepEqual(remainingFilings.coverage, [{
    source: 'filed-documents', scope: 'confirmed-links', visibleCount: 2,
    from: '2026-12-01', through: '2026-12-03', partialOriginals: true
  }]);
  serveGraph = () => Response.json(message);
  messengerCurrent = false;
  assert.equal((await call({ ...applied, knowledge: { ...applied.knowledge, recordId: 'changed-intent' } })).code, 'conflict');
  assert.equal((await call(make('known-replacement', 'replacement'))).code, 'conflict');
  assert.equal((await call({ schemaVersion: 1, offset: 0 }, listSms)).code, 'capability-unavailable');
  const messageAt = Date.parse('2026-12-06T12:40:00Z');
  const smsText = 'Fictional selected SMS ' + 'x'.repeat(44_000);
  const incoming = { id: 71, threadId: 12, address: '+12025550101', person: null, date: messageAt, dateSent: 0,
    read: true, type: 1, body: smsText, status: -1 };
  const outgoing = { ...incoming, id: 72, type: 2 };
  const drafts = Array.from({ length: 177 }, (_, index) => ({ ...incoming, id: 100 + index, type: 3, body: null }));
  const other = Array.from({ length: 21 }, (_, index) => ({ ...incoming, id: 400 + index, date: messageAt - index - 1, body: 'Other fictional text' }));
  const smsFile = join(stateDir, 'sms-history.json');
  const retained = { schemaVersion: 1, accountScope: 'fictional-handset',
    query: { startTime: messageAt - 30, endTime: messageAt + 2, limit: 200, offset: 0 },
    payload: { ok: true, count: 200, messages: [incoming, outgoing, ...drafts, ...other],
      mmsRequested: false, mmsIncluded: false } };
  async function retainSms(snapshot = retained) {
    const bytes = JSON.stringify(snapshot);
    await writeFile(smsFile, bytes);
    smsConfig = { root: stateDir, expectedSha256: createHash('sha256').update(bytes).digest('hex') };
  }
  await retainSms();
  const browse = await call({ schemaVersion: 1, offset: 0 }, listSms);
  assert.equal(browse.items.length, 20);
  assert.equal(browse.nextOffset, 20);
  assert.deepEqual(browse.window, { ...retained.query, count: 23, skippedCount: 177, pageLimitReached: true });
  assert.equal((await call({ schemaVersion: 1, offset: 20 }, listSms)).items.length, 3);
  const selectedSms = browse.items.find(item => item.direction === 'received');
  const sentSms = browse.items.find(item => item.direction === 'sent');
  assert.equal(selectedSms.excerpt, sentSms.excerpt);
  assert.notEqual(selectedSms.messageId, sentSms.messageId);
  const { sourceId, messageId, messageRevision } = selectedSms;
  const smsContactInput = { schemaVersion: 1, entityId: person.entityId,
    evidence: { sourceKind: 'sms', sourceId, messageId, messageRevision } };
  const smsContact = await call(smsContactInput, reviewContact);
  const outgoingContact = await call({ ...smsContactInput, evidence: { ...smsContactInput.evidence,
    messageId: sentSms.messageId, messageRevision: sentSms.messageRevision } }, reviewContact);
  assert.equal(smsContact.contact.role, 'sender');
  assert.equal(outgoingContact.contact.role, 'recipient');
  assert.equal(outgoingContact.contact.value, smsContact.contact.value);
  assert.notEqual(outgoingContact.contact.evidenceRevision, smsContact.contact.evidenceRevision);
  const phoneAssignment = { ...smsContactInput, action: 'contact-assignment', logicalOperationId: 'fictional-phone-assignment',
    entityRevision: smsContact.entityRevision, assignmentId: null, expectedRevision: null,
    evidenceRevision: smsContact.contact.evidenceRevision, from: '2026-12-01', until: null };
  assert.equal((await call({ ...phoneAssignment, evidenceRevision: outgoingContact.contact.evidenceRevision })).code, 'conflict');
  const smsIntent = { schemaVersion: 1, action: 'sms-correspondent', logicalOperationId: 'confirm-exact-sms',
    entityId: person.entityId, entityRevision: person.entityRevision, expectedRevision: null, sourceId, messageId, messageRevision };
  assert.equal((await call({ ...smsIntent, sourceId: '0'.repeat(64) })).code, 'not-found');
  assert.equal((await call({ ...smsIntent, messageId: sentSms.messageId })).code, 'not-found');
  revokeOnRead = true;
  assert.equal((await call(smsIntent)).code, 'unauthenticated');
  assert.equal((await call(phoneAssignment)).code, 'unauthenticated');
  assert.equal(metadata.getOperation(smsIntent.logicalOperationId), null);
  current = true;
  revokeOnRead = false;
  for (const intent of [smsIntent, phoneAssignment]) {
    let statusReads = 0;
    beforeStatus = async () => {
      if (++statusReads !== 2) return;
      const original = await readFile(smsFile);
      await rename(smsFile, join(stateDir, `withdrawn-${intent.action}.json`));
      await writeFile(smsFile, original);
    };
    assert.equal((await call(intent)).code, 'capability-unavailable');
    assert.equal(metadata.getOperation(intent.logicalOperationId), null);
  }
  beforeStatus = undefined;
  const concurrentContacts = await Promise.all([call(phoneAssignment), call({ ...phoneAssignment, logicalOperationId: 'competing-phone-assignment' })]);
  const phoneReceipt = concurrentContacts.find(item => item.assignmentId);
  const successfulPhone = concurrentContacts[0] === phoneReceipt ? phoneAssignment : { ...phoneAssignment, logicalOperationId: 'competing-phone-assignment' };
  assert.equal(phoneReceipt.assignmentRevision, 1);
  assert.equal(concurrentContacts.filter(item => item.code === 'conflict').length, 1);
  assert.equal(metadata.getSmsAssociation(smsContactInput.evidence), null);
  const correctedPhone = { ...phoneAssignment, logicalOperationId: 'correct-contact-period', assignmentId: phoneReceipt.assignmentId,
    expectedRevision: 1, until: '2026-12-07' };
  assert.deepEqual(await call(correctedPhone), { ...phoneReceipt, assignmentRevision: 2 });
  assert.equal((await call({ ...correctedPhone, logicalOperationId: 'stale-contact-period' })).code, 'conflict');
  assert.equal((await call({ ...successfulPhone, from: '2026-11-01' })).code, 'conflict');
  const competingSms = { ...smsIntent, logicalOperationId: 'competing-exact-sms' };
  const concurrent = await Promise.all([call(smsIntent), call(competingSms)]);
  assert.equal(concurrent.filter(reply => reply.code === 'conflict').length, 1);
  const appliedSms = concurrent[0].associationRevision ? smsIntent : competingSms;
  const smsReceipt = { entityId: person.entityId, associationRevision: 1 };
  const smsRead = { schemaVersion: 1, ...smsReceipt, sourceId, messageId };
  assert.deepEqual(await call(appliedSms), smsReceipt);
  assert.deepEqual(await call(smsRead, readSms), { original: { timestamp: messageAt, direction: 'received', address: incoming.address, text: smsText } });
  await retainSms({ ...retained, query: { ...retained.query, startTime: Date.parse('2026-12-04T00:00:00Z') } });
  const retainedSearch = { from: '2026-12-04', through: '2026-12-06' };
  const smsHistory = await call({ schemaVersion: 1, entityId: person.entityId }, readHistory);
  assert.deepEqual(smsHistory.rows.filter(row => row.sms).map(row => row.sms), [{ ...smsReceipt, sourceId, messageId }]);
  assert.deepEqual(smsHistory.coverage.find(entry => entry.source === 'sms'),
    { source: 'sms', scope: 'confirmed-links', visibleCount: 1, from: '2026-12-06', through: '2026-12-06', retainedSearch, partialProviderWindow: true });
  const noMessages = await call({ schemaVersion: 1, entityId: person.entityId,
    filter: { kind: 'message', until: '2026-12-05' } }, readHistory);
  assert.deepEqual(noMessages.coverage.find(entry => entry.source === 'sms'),
    { source: 'sms', scope: 'confirmed-links', visibleCount: 0, from: null, through: null, retainedSearch, partialProviderWindow: true });
  await retainSms({ ...retained, query: { ...retained.query, offset: 200 }, payload: { ...retained.payload, count: 1, messages: [incoming] } });
  const lastRetainedPage = await call({ schemaVersion: 1, entityId: person.entityId }, readHistory);
  assert.deepEqual(lastRetainedPage.coverage.find(entry => entry.source === 'sms'), {
    source: 'sms', scope: 'confirmed-links', visibleCount: 1, from: '2026-12-06', through: '2026-12-06',
    retainedSearch: { from: '2026-12-06', through: '2026-12-06' }, partialProviderWindow: true
  });
  await retainSms();
  const correctedSms = await call({ ...smsIntent, logicalOperationId: 'correct-exact-sms', entityId: established.entityId,
    entityRevision: 2, expectedRevision: 1 });
  assert.deepEqual(correctedSms, { entityId: established.entityId, associationRevision: 2 });
  assert.equal((await call(smsRead, readSms)).code, 'not-found');
  metadata.close();
  metadata = openCommandCenterMetadataService({ stateDir, capabilities: { notes: true } });
  assert.deepEqual(await call(appliedSms), smsReceipt);
  const correctedRead = { ...smsRead, ...correctedSms };
  assert.equal((await call(correctedRead, readSms)).original.text, smsText);
  const manual = { ...outgoing, id: 901 };
  const ambiguous = { ...outgoing, id: 902, address: '+12025550102' };
  const earlier = { ...outgoing, id: 903, date: messageAt - 2 * 86_400_000 };
  const newRows = [manual, ambiguous, earlier];
  retained.payload.messages.splice(-3, 3, ...newRows);
  retained.query.startTime = earlier.date;
  await retainSms();
  const snapshotPage = await call({ schemaVersion: 1, offset: 0 }, listSms);
  const lastPage = await call({ schemaVersion: 1, offset: 20 }, listSms);
  const outgoingRows = [...snapshotPage.items, ...lastPage.items].filter(item => item.direction === 'sent');
  assert.equal(outgoingRows.length, 4);
  const manualRow = outgoingRows.find(item => item.timestamp === messageAt && item.address === outgoing.address && item.messageId !== sentSms.messageId);
  const ambiguousRow = outgoingRows.find(item => item.address === ambiguous.address);
  const earlierRow = outgoingRows.find(item => item.timestamp === earlier.date);
  const selectors = item => ({ sourceId: item.sourceId, messageId: item.messageId, messageRevision: item.messageRevision });
  const existingManual = { ...smsIntent, ...selectors(manualRow), logicalOperationId: 'retain-manual-sms-before-match' };
  assert.equal((await call(existingManual)).associationRevision, 1);
  const sentEvidence = { sourceKind: 'sms', ...selectors(sentSms) };
  const assignmentFor = async (item, entityId, logicalOperationId, from) => {
    const input = { schemaVersion: 1, entityId, evidence: { sourceKind: 'sms', ...selectors(item) } };
    const result = await call(input, reviewContact);
    return call({ ...input, action: 'contact-assignment', logicalOperationId, entityRevision: result.entityRevision,
      evidenceRevision: result.contact.evidenceRevision, assignmentId: null, expectedRevision: null, from, until: null });
  };
  const recipient = await assignmentFor(sentSms, established.entityId, 'match-verified-recipient', '2026-12-05');
  assert.equal(recipient.assignmentRevision, 1);
  assert.equal((await call({ schemaVersion: 1, entityId: established.entityId, evidence: sentEvidence }, reviewContact)).assignments.length, 1);
  assert.equal((await assignmentFor(ambiguousRow, person.entityId, 'ambiguous-recipient-person', '2026-12-01')).assignmentRevision, 1);
  assert.equal((await assignmentFor(ambiguousRow, established.entityId, 'ambiguous-recipient-company', '2026-12-01')).assignmentRevision, 1);
  const bulk = { schemaVersion: 1, action: 'sms-match-recipients', logicalOperationId: 'match-approved-sent-sms',
    sourceId: snapshotPage.sourceId, snapshotRevision: snapshotPage.snapshotRevision };
  assert.equal((await call({ ...bulk, snapshotRevision: '0'.repeat(64) })).code, 'conflict');
  let matchStatusReads = 0;
  let withdrawLateRecipient;
  beforeStatus = async () => {
    if (++matchStatusReads !== 2) return;
    beforeStatus = undefined;
    const late = await assignmentFor(sentSms, person.entityId, 'recipient-confirmed-after-match-read', '2026-12-05');
    withdrawLateRecipient = { schemaVersion: 1, action: 'contact-assignment-withdraw', logicalOperationId: 'withdraw-late-recipient',
      entityId: person.entityId, entityRevision: person.entityRevision, assignmentId: late.assignmentId, expectedRevision: 1 };
    assert.equal(late.assignmentRevision, 1);
  };
  assert.equal((await call(bulk)).code, 'conflict');
  beforeStatus = undefined;
  assert.equal(metadata.getOperation(bulk.logicalOperationId), null);
  assert.equal((await call(withdrawLateRecipient)).withdrawn, true);
  revokeOnRead = true;
  assert.equal((await call(bulk)).code, 'unauthenticated');
  current = true;
  revokeOnRead = false;
  const matchReceipt = await call(bulk);
  assert.deepEqual(matchReceipt, { sourceId, snapshotRevision: snapshotPage.snapshotRevision,
    alreadyLinked: 1, unmatched: 1, needsReview: 1, unavailable: 0, notEligible: 19, linked: 1 });
  assert.equal(metadata.getSmsAssociation(selectors(manualRow)).entityId, person.entityId);
  assert.equal(metadata.getSmsAssociation(selectors(earlierRow)), null);
  assert.equal(metadata.getSmsAssociation(selectors(ambiguousRow)), null);
  assert.equal((await call({ schemaVersion: 1, entityId: established.entityId, sourceId,
    messageId: sentSms.messageId, associationRevision: 1 }, readSms)).original.direction, 'sent');
  const matchedHistory = await call({ schemaVersion: 1, entityId: established.entityId }, readHistory);
  assert.equal(matchedHistory.rows.find(row => row.sms?.messageId === sentSms.messageId).label, 'Sent SMS · Matched recipient');
  filedDocuments.get('filed-invoice').removed = false;
  messengerCurrent = true;
  serveGraph = () => Response.json({ ...message, from: { emailAddress: { address: 'Fixture.Sales@Example.Test' } } });
  const smsMergePreview = await call(mergeSelection, previewReview);
  assert.ok(smsMergePreview.plan, JSON.stringify(smsMergePreview));
  assert.notEqual(smsMergePreview.plan.planDigest, mergePreview.plan.planDigest);
  assert.ok(smsMergePreview.plan.effects.some(({ target, assertedEntityId }) => target.kind === 'source-role'
    && target.role === 'recipient' && assertedEntityId === established.entityId));
  assert.ok(smsMergePreview.plan.effects.some(({ target }) => target.kind === 'contact-assignment' && target.role === 'recipient'));
  const legacyClaim = { kind: 'company', id: 'company-a' };
  metadata.ingestOpenLoopObservation({ schemaVersion: 1, logicalOperationId: 'fixture-legacy-source', observation: {
    schemaVersion: 1, observationId: 'fixture-legacy-source', type: 'general', historicalBaseline: false,
    source: { system: 'fictional', kind: 'message', externalId: 'fixture-legacy-source', version: 'v1' },
    occurredAt: at, observedAt: at, entityRefs: [legacyClaim], facts: { summary: 'A fictional earlier claim.' }
  } });
  metadata.recordEntityCorrection({ schemaVersion: 1, logicalOperationId: 'fixture-legacy-correction', correction: {
    schemaVersion: 1, correctionId: 'fixture-legacy-correction', targetObservationId: 'fixture-legacy-source',
    targetEntity: legacyClaim, action: 'confirm', actorId: 'fixture-operator', rationale: 'Fictional exact context.', correctedAt: at
  } });
  assert.equal((await call(mergeSelection, previewReview)).code, 'capability-unavailable');
  filedDocuments.get('filed-invoice').removed = true;
  messengerCurrent = false;
  serveGraph = () => Response.json(message);
  const correctedMatch = await call({ ...existingManual, ...selectors(sentSms), expectedRevision: 1, logicalOperationId: 'correct-bulk-match-explicitly' });
  assert.deepEqual(correctedMatch, { entityId: person.entityId, associationRevision: 2 });
  assert.deepEqual(await call(bulk), matchReceipt);
  const repeated = await call({ ...bulk, logicalOperationId: 'match-same-source-again' });
  assert.equal(repeated.linked, 0);
  assert.equal(repeated.alreadyLinked, 2);
  assert.equal(metadata.getSmsAssociation(selectors(sentSms)).entityId, person.entityId);
  metadata.close();
  metadata = openCommandCenterMetadataService({ stateDir, capabilities: { notes: true } });
  assert.deepEqual(await call(bulk), matchReceipt);
  assert.equal(metadata.getSmsAssociation(selectors(sentSms)).revision, 2);
  retained.accountScope = 'another-fictional-handset';
  await retainSms();
  assert.equal((await call(correctedRead, readSms)).code, 'not-found');
  retained.accountScope = 'fictional-handset';
  incoming.body = 'A different exact SMS revision';
  await retainSms();
  assert.equal((await call(correctedRead, readSms)).code, 'not-found');
  await rm(smsFile);
  assert.deepEqual(await call(successfulPhone), phoneReceipt);
  assert.deepEqual(await call(bulk), matchReceipt);
  const withdraw = { schemaVersion: 1, action: 'contact-assignment-withdraw', logicalOperationId: 'withdraw-contact-after-source-loss',
    entityId: person.entityId, entityRevision: smsContact.entityRevision, assignmentId: phoneReceipt.assignmentId, expectedRevision: 2 };
  const withdrew = { ...phoneReceipt, assignmentRevision: 3, withdrawn: true };
  assert.deepEqual(await call(withdraw), withdrew);
  assert.deepEqual(await call(withdraw), withdrew);
  retained.accountScope = 'fictional-handset';
  incoming.body = smsText;
  await retainSms();
  assert.deepEqual((await call(smsContactInput, reviewContact)).assignments, []);
  assert.equal((await call(correctedRead, readSms)).original.text, smsText);
  await rm(smsFile);
  assert.deepEqual(await call(appliedSms), smsReceipt);
  const withoutSms = await call({ schemaVersion: 1, entityId: established.entityId }, readHistory);
  assert.ok(!withoutSms.rows.some(row => row.sms));
  assert.deepEqual(withoutSms.coverage.find(entry => entry.source === 'sms'), { source: 'sms', scope: 'unknown', reason: 'source-unavailable' });
  const newRecipient = '+12025550109';
  retained.payload = { ...retained.payload, count: 5, messages: [
    { ...outgoing, id: 8001, address: newRecipient },
    { ...outgoing, id: 8002, address: newRecipient, date: messageAt - 1 },
    { ...incoming, id: 8003, address: newRecipient },
    { ...outgoing, id: 8004, address: '+12025550189' },
    { ...outgoing, id: 8005, address: newRecipient, date: Date.parse('2026-12-05T12:00:00Z') }
  ] };
  retained.query = { ...retained.query, startTime: messageAt - 2 * 86_400_000 };
  await retainSms();
  const newPage = await call({ schemaVersion: 1, offset: 0 }, listSms);
  const [firstSent, secondSent] = newPage.items.filter(item => item.direction === 'sent' && item.address === newRecipient
    && item.timestamp >= messageAt - 1);
  const action = { schemaVersion: 1, action: 'sms-establish-recipient', logicalOperationId: 'fixture-new-recipient',
    sourceId: newPage.sourceId, snapshotRevision: newPage.snapshotRevision, messageId: firstSent.messageId, messageRevision: firstSent.messageRevision,
    knowledge: make('unused', 'fictional-new-recipient').knowledge, from: '2026-12-06', until: '2026-12-07' };
  assert.equal((await call({ ...action, from: '2026-12-07', until: null })).code, 'conflict');
  const receive = newPage.items.find(row => row.direction === 'received');
  assert.equal((await call({ ...action, messageId: receive.messageId, messageRevision: receive.messageRevision })).code, 'conflict');
  const competing = await Promise.all([call(action), call({ ...action, logicalOperationId: 'fixture-competing-recipient' })]);
  const receiver = competing.find(item => item.entityId);
  const accepted = competing[0].entityId ? action : { ...action, logicalOperationId: 'fixture-competing-recipient' };
  assert.equal(competing.find(item => item.code).code, 'conflict');
  assert.ok(receiver, JSON.stringify(competing));
  assert.equal(receiver.linked, 2);
  for (const row of newPage.items) {
    const link = metadata.getSmsAssociation({ sourceId: newPage.sourceId, messageId: row.messageId });
    assert.equal(link?.entityId, [firstSent, secondSent].includes(row) ? receiver.entityId : undefined);
  }
  const afterReceiving = await call({ schemaVersion: 1, offset: 0 }, listSms);
  assert.equal(afterReceiving.items.find(row => row.messageId === firstSent.messageId).automatic, undefined);
  assert.equal(afterReceiving.items.find(row => row.messageId === secondSent.messageId).automatic, true);
  metadata.close();
  metadata = openCommandCenterMetadataService({ stateDir, capabilities: { notes: true } });
  assert.deepEqual(await call(accepted), receiver);
  assert.equal((await call({ ...accepted, until: null })).code, 'conflict');
  retained.payload.messages.push({ ...outgoing, id: 8006, address: newRecipient, date: messageAt + 1 });
  retained.payload.count++;
  await retainSms();
  const laterPage = await call({ schemaVersion: 1, offset: 0 }, listSms);
  const future = laterPage.items.find(item => item.timestamp === messageAt + 1);
  const duplicateRecipient = await call({ ...action, logicalOperationId: 'fixture-overlapping-recipient',
    snapshotRevision: laterPage.snapshotRevision, messageId: future.messageId, messageRevision: future.messageRevision,
    knowledge: make('unused', 'fictional-independent-recipient').knowledge });
  assert.equal(duplicateRecipient.code, 'conflict');
  assert.equal(metadata.getEntityByKnowledgeRecord(make('unused', 'fictional-independent-recipient').knowledge), null);
  const followUp = await call({ schemaVersion: 1, action: 'sms-match-recipients', logicalOperationId: 'fixture-continued-matching',
    sourceId: laterPage.sourceId, snapshotRevision: laterPage.snapshotRevision });
  assert.equal(followUp.linked, 1);
  assert.equal(metadata.getSmsAssociation({ sourceId: laterPage.sourceId, messageId: future.messageId }).entityId, receiver.entityId);
  const quietNumber = '+12025550129';
  const rawQuiet = [
    { ...outgoing, id: 8201, address: quietNumber, date: messageAt + 10 },
    { ...outgoing, id: 8202, address: quietNumber, date: messageAt + 8 },
    { ...incoming, id: 8203, address: quietNumber, date: messageAt + 11 },
    { ...outgoing, id: 8204, address: '+12025550139', date: messageAt + 12 }
  ];
  retained.payload = { ...retained.payload, messages: rawQuiet, count: rawQuiet.length };
  retained.query.endTime = messageAt + 50;
  await retainSms();
  const quietPage = await call({ schemaVersion: 1, offset: 0 }, listSms);
  const anchor = quietPage.items.find(item => item.timestamp === messageAt + 10);
  const quietKnowledge = make('unused', 'fictional-quiet-recipient').knowledge;
  const authorize = { ...action, action: 'sms-authorize-recipient', logicalOperationId: 'fixture-authorize-recipient',
    snapshotRevision: quietPage.snapshotRevision, messageId: anchor.messageId, messageRevision: anchor.messageRevision, knowledge: quietKnowledge };
  const authorizedRecipient = await call(authorize);
  assert.equal(authorizedRecipient.state, 'pending');
  assert.equal(metadata.getEntityByKnowledgeRecord(quietKnowledge), null);
  assert.equal(metadata.getSmsAssociation({ sourceId: quietPage.sourceId, messageId: anchor.messageId }), null);
  const runQuietMatch = (page, logicalOperationId) => call({ schemaVersion: 1, action: 'sms-match-recipients', logicalOperationId,
    sourceId: page.sourceId, snapshotRevision: page.snapshotRevision });
  assert.equal((await runQuietMatch(quietPage, 'fixture-no-later-original')).created, undefined);

  const withdrawAnchor = quietPage.items.find(item => item.timestamp === messageAt + 12);
  const neverCreated = make('unused', 'fictional-withdrawn-recipient').knowledge;
  const withdrawnRegistration = await call({ ...authorize, logicalOperationId: 'fixture-authorize-to-withdraw',
    knowledge: neverCreated, messageId: withdrawAnchor.messageId, messageRevision: withdrawAnchor.messageRevision });
  const withdrawRecipient = { schemaVersion: 1, action: 'sms-withdraw-recipient', logicalOperationId: 'fixture-withdraw-recipient',
    authorizationId: withdrawnRegistration.authorizationId };
  const withdrewRecipient = await call(withdrawRecipient);
  assert.equal(withdrewRecipient.state, 'withdrawn');
  assert.deepEqual(await call(withdrawRecipient), withdrewRecipient);

  metadata.close();
  metadata = openCommandCenterMetadataService({ stateDir, capabilities: { notes: true } });
  assert.deepEqual(await call(authorize), authorizedRecipient);
  retained.payload.messages.push({ ...outgoing, id: 8205, address: quietNumber, date: messageAt + 20 },
    { ...outgoing, id: 8206, address: '+12025550139', date: messageAt + 21 });
  retained.payload.count = retained.payload.messages.length;
  await retainSms();
  const withLater = await call({ schemaVersion: 1, offset: 0 }, listSms);
  assert.deepEqual(withLater.pendingRecipients.map(item => item.authorizationId), [authorizedRecipient.authorizationId]);
  const originalAddress = rawQuiet[0].address;
  rawQuiet[0].address = '+12025550149';
  await retainSms();
  const contradictedPage = await call({ schemaVersion: 1, offset: 0 }, listSms);
  const replacedAnchor = contradictedPage.items.find(item => item.messageId === anchor.messageId);
  assert.notEqual(replacedAnchor.messageRevision, anchor.messageRevision);
  const held = await runQuietMatch(contradictedPage, 'fixture-conflicting-recipient-original');
  assert.equal(held.created, undefined);
  assert.equal(held.linked, 0);
  assert.equal(held.needsReview, 1);
  assert.equal(metadata.getEntityByKnowledgeRecord(quietKnowledge), null);
  assert.deepEqual((await call({ schemaVersion: 1, offset: 0 }, listSms)).pendingRecipients.map(item => item.authorizationId),
    [authorizedRecipient.authorizationId]);
  rawQuiet[0].address = originalAddress;
  const { date: originalDate, type: originalType } = rawQuiet[0];
  for (const [label, correction] of [['date', { date: originalDate - 1 }], ['direction', { type: 1 }], ['draft', { type: 3 }]]) {
    Object.assign(rawQuiet[0], { date: originalDate, type: originalType }, correction);
    await retainSms();
    const correctedPage = await call({ schemaVersion: 1, offset: 0 }, listSms);
    assert.ok(!correctedPage.items.some(item => item.messageId === anchor.messageId));
    const blocked = await runQuietMatch(correctedPage, 'fixture-corrected-recipient-' + label);
    assert.equal(blocked.created, undefined);
    assert.equal(blocked.linked, 0);
    assert.equal(blocked.needsReview, 1);
    assert.equal(metadata.getEntityByKnowledgeRecord(quietKnowledge), null);
  }
  Object.assign(rawQuiet[0], { date: originalDate, type: originalType });
  await retainSms();
  const originalStart = retained.query.startTime;
  const fullRetained = retained.payload.messages;
  retained.payload.messages = fullRetained.filter(item => item !== rawQuiet[0]);
  retained.payload.count = retained.payload.messages.length;
  await retainSms();
  const completeWindow = await call({ schemaVersion: 1, offset: 0 }, listSms);
  assert.equal(completeWindow.window.offset, 0);
  assert.equal(completeWindow.window.pageLimitReached, false);
  const missing = await runQuietMatch(completeWindow, 'fixture-missing-recipient-original-in-complete-window');
  assert.equal(missing.created, undefined);
  assert.equal(missing.linked, 0);
  assert.equal(missing.needsReview, 1);
  assert.equal(metadata.getEntityByKnowledgeRecord(quietKnowledge), null);
  retained.query.startTime = messageAt + 20;
  retained.payload.messages = fullRetained.filter(item => item.date >= retained.query.startTime);
  retained.payload.count = retained.payload.messages.length;
  await retainSms();
  const laterWindow = await call({ schemaVersion: 1, offset: 0 }, listSms);
  assert.ok(laterWindow.items.every(item => item.messageId !== anchor.messageId));
  const normalResults = await Promise.all([runQuietMatch(laterWindow, 'fixture-automatic-create'), runQuietMatch(laterWindow, 'fixture-competing-automatic-create')]);
  assert.equal(normalResults.reduce((total, item) => total + (item.created ?? 0), 0), 1);
  const createdId = metadata.getEntityByKnowledgeRecord(quietKnowledge);
  assert.ok(createdId);
  assert.equal(metadata.getEntityByKnowledgeRecord(neverCreated), null);
  const eligibleMessage = withLater.items.find(item => item.timestamp === messageAt + 20);
  const createdLink = metadata.getSmsAssociation({ sourceId: withLater.sourceId, messageId: eligibleMessage.messageId });
  assert.equal(createdLink.entityId, createdId);
  assert.equal((await call({ schemaVersion: 1, entityId: createdId, sourceId: withLater.sourceId,
    messageId: eligibleMessage.messageId, associationRevision: 1 }, readSms)).original.direction, 'sent');
  assert.deepEqual(await runQuietMatch(laterWindow, 'fixture-automatic-create'), normalResults[0]);
  retained.query.startTime = originalStart;
  retained.payload.messages = fullRetained;
  retained.payload.count = fullRetained.length;
  await retainSms();
  assert.equal((await call({ ...withdrawRecipient, logicalOperationId: 'fixture-withdraw-established', authorizationId: authorizedRecipient.authorizationId })).code, 'conflict');
  const copyReference = {
    referenceId: 'fictional-verified-quote-copy', topicId: 'fixture-topic',
    path: 'filed-quote-copy.pdf', observedRevision: quote.attachmentRevision
  };
  filedDocuments.set(copyReference.referenceId, copyReference);
  metadata.createSourceReference({ version: 1, referenceId: copyReference.referenceId, topicId: copyReference.topicId,
    observedRevision: copyReference.observedRevision, sourceSystem: 'obsidian', sourceKind: 'document',
    externalSourceId: '/fictional/' + copyReference.path });
  const withCopy = { ...historyInput, entityId: nextCompany.entityId };
  const copied = await call({ schemaVersion: 1, action: 'filed-document-issuer', logicalOperationId: 'fixture-filed-quote-copy',
    ...copyReference, entityId: nextCompany.entityId, entityRevision: 1, expectedRevision: null, documentKind: 'quote', documentDate: '2026-12-03' });
  assert.equal(copied.associationRevision, 1);
  const exactCopy = { entityId: nextCompany.entityId, referenceId: copied.referenceId, associationRevision: 1 };
  const selectedPair = { schemaVersion: 1, action: 'quote-copy', logicalOperationId: 'fixture-confirm-quote-copy',
    ...exactCopy, entityRevision: 1, quoteId: issued.quoteId, quoteRevision: 2, decision: 'group', expectedGroupingId: null };
  const candidate = { filedDocument: exactCopy, label: copyReference.path, date: '2026-12-03' };
  const beforeCopy = await call(withCopy, readHistory);
  assert.equal(beforeCopy.rows.filter(row => row.kind === 'quote').length, 2);
  assert.deepEqual(beforeCopy.rows.find(row => row.kind === 'quote' && row.email?.quoteId === selectedPair.quoteId).copyCandidates, [candidate]);
  assert.equal((await call({ ...selectedPair, referenceId: 'filed-quote' })).code, 'conflict');
  const attachmentFixture = serveAttachment;
  serveAttachment = () => {
    current = false;
    return attachmentFixture();
  };
  assert.equal((await call(selectedPair)).code, 'unauthenticated');
  assert.equal(metadata.getOperation(selectedPair.logicalOperationId), null);
  current = true;
  serveAttachment = attachmentFixture;
  const competingPair = { ...selectedPair, logicalOperationId: 'fixture-copy-competing' };
  const competingCopies = await Promise.all([call(selectedPair), call(competingPair)]);
  assert.equal(competingCopies.filter(item => item.code === 'conflict').length, 1);
  const group = competingCopies.find(item => item.groupingId);
  const pair = group.groupingId === selectedPair.logicalOperationId ? selectedPair : competingPair;
  assert.deepEqual(await call(pair), group);
  assert.equal((await call({ ...pair, quoteRevision: 1 })).code, 'conflict');
  const afterCopy = await call(withCopy, readHistory);
  assert.equal(afterCopy.rows.filter(row => row.kind === 'quote').length, 1);
  const groupedQuote = afterCopy.rows.find(row => row.kind === 'quote' && row.email?.quoteId === pair.quoteId);
  assert.deepEqual(groupedQuote.filedCopies, [{ ...candidate, groupingId: group.groupingId }]);
  assert.deepEqual(await call({ schemaVersion: 1, ...groupedQuote.filedCopies[0].filedDocument }, readDocument),
    { document: { ...copyReference, sourceKind: 'document' } });
  assert.equal((await call({ schemaVersion: 1, ...groupedQuote.email, byteOffset: 0 }, readEmail)).attachment.status, 'available');
  assert.equal(afterCopy.coverage.find(entry => entry.source === 'filed-documents').visibleCount, 1);
  assert.equal(afterCopy.coverage.find(entry => entry.source === 'email').visibleCount, 2);
  const byFiledDate = await call({ ...withCopy, filter: { since: '2026-12-03', kind: 'quote' } }, readHistory);
  assert.deepEqual(byFiledDate.rows.map(row => row.filedDocument), [exactCopy]);
  copyReference.removed = true;
  const afterWithdrawal = await call(withCopy, readHistory);
  assert.equal(afterWithdrawal.rows.find(row => row.kind === 'quote' && row.email?.quoteId === pair.quoteId).filedCopies, undefined);
  const separate = { ...pair, logicalOperationId: 'fixture-separate-quote-copy', decision: 'separate', expectedGroupingId: group.groupingId };
  const separated = await call(separate);
  assert.equal(separated.decision, 'separate');
  copyReference.removed = false;
  assert.equal((await call(withCopy, readHistory)).rows.filter(row => row.kind === 'quote').length, 2);
  assert.deepEqual(await call(pair), group);
  assert.deepEqual(await call(separate), separated);
  assert.equal((await call({ ...separate, logicalOperationId: 'fixture-stale-copy-separation' })).code, 'conflict');
  assert.equal(metadata.getEntityQuote({ entityId: nextCompany.entityId, quoteId: pair.quoteId }).quoteRevision, 2);
  assert.equal(metadata.getFiledDocumentAssociation(pair.referenceId).revision, 1);

  const adoptOldLink = { ...make('adopt-history'), action: 'relink', entityId: nextCompany.entityId, expectedRevision: 1 };
  assert.equal((await call(adoptOldLink)).code, 'conflict');
  const restore = { ...make('restore-original-link'), action: 'relink', entityId: established.entityId, expectedRevision: 2 };
  const restored = { ...established, entityRevision: 3 };
  assert.deepEqual(await call(restore), restored);
  assert.deepEqual(await call(restore), restored);
  assert.equal(metadata.getEntityByKnowledgeRecord(restore.knowledge), established.entityId);
  assert.deepEqual(await call(applied), established);
  const messages = Array.from({ length: 205 }, (_, index) => ({
    ...incoming, id: 9000 + index, date: messageAt + 204 - index, body: 'Fictional retained page row ' + index
  }));
  const pageAt = (offset, entries) => ({
    query: { startTime: messageAt, endTime: messageAt + 204, limit: 200, offset },
    payload: { ...retained.payload, count: entries.length, messages: entries }
  });
  const bundle = { schemaVersion: 2, accountScope: retained.accountScope,
    pages: [pageAt(0, messages.slice(0, 200)), pageAt(200, messages.slice(200))] };
  await retainSms(bundle);
  const multi = await call({ schemaVersion: 1, offset: 0 }, listSms);
  assert.deepEqual(multi.window, { ...bundle.pages[0].query, count: 205, skippedCount: 0, pageLimitReached: false });
  assert.equal(multi.sourceId, sourceId);
  const finalPage = { schemaVersion: 1, offset: 200, snapshotRevision: multi.snapshotRevision };
  const last = await call(finalPage, listSms);
  assert.equal(last.items.length, 5);
  assert.equal(last.nextOffset, null);
  const finalMessage = last.items.at(-1);
  const committedLast = await call({ ...smsIntent, ...selectors(finalMessage), entityId: person.entityId,
    logicalOperationId: 'link-sms-from-second-provider-page' });
  assert.equal(committedLast.associationRevision, 1);
  assert.equal((await call({ schemaVersion: 1, ...committedLast,
    sourceId, messageId: finalMessage.messageId }, readSms)).original.text, 'Fictional retained page row 204');
  for (const pages of [
    [bundle.pages[0], pageAt(201, messages.slice(200))],
    [bundle.pages[0], pageAt(200, [messages[0]])],
    [bundle.pages[0], { ...bundle.pages[1], query: { ...bundle.pages[1].query, endTime: messageAt + 205 } }],
    [...bundle.pages, pageAt(205, [])]
  ]) {
    await retainSms({ ...bundle, pages });
    assert.equal((await call(finalPage, listSms)).code, 'capability-unavailable');
  }
  await retainSms({ ...bundle, pages: [bundle.pages[0]] });
  assert.equal((await call(finalPage, listSms)).code, 'conflict');
  await retainSms(bundle);
  assert.deepEqual(await call(finalPage, listSms), { ...last, items: last.items.map(item =>
    item.messageId === finalMessage.messageId ? { ...item, associationRevision: 1 } : item) });
  const batchMessages = ['a', 'e', 'f'].map((suffix, index) => {
    const message = { ...originalMessenger, messageId: 'cc-messenger-history-' + suffix.repeat(64),
      text: 'Fictional message ' + (index + 1), ...(index === 2 ? { author: 'Another fictional sender' } : {}) };
    messengerOriginals.set(message.messageId, message);
    return { messageId: message.messageId, messageRevision: message.messageRevision };
  });
  messengerCurrent = true;
  const batch = { schemaVersion: 1, action: 'messenger-senders', logicalOperationId: 'fixture-review-page-messages',
    historyId: messengerSelector.historyId, entityId: person.entityId, entityRevision: person.entityRevision,
    messages: batchMessages.slice(0, 2) };
  const selectedMessage = message => metadata.getMessengerSenderAssociation({ historyId: batch.historyId, messageId: message.messageId });
  assert.equal((await call({ ...batch, messages: [batchMessages[0], batchMessages[2]] })).code, 'conflict');
  assert.equal((await call({ ...batch, messages: [batchMessages[0], batchMessages[0]] })).code, 'invalid-request');
  assert.equal((await call({ ...batch, messages: [batchMessages[0], { ...batchMessages[1], messageRevision: '0'.repeat(64) }] })).code, 'not-found');
  assert.equal((await call({ ...batch, messages: [batchMessages[0], { messageId: messengerSelector.messageId,
    messageRevision: messengerSelector.messageRevision }] })).code, 'conflict', 'one already-linked original aborts the whole batch');
  assert.equal(selectedMessage(batchMessages[0]), null);
  assert.equal(metadata.getOperation(batch.logicalOperationId), null);
  const batchReceipt = await call(batch);
  assert.deepEqual(batchReceipt, { entityId: person.entityId, historyId: batch.historyId,
    linked: batch.messages.map(item => ({ messageId: item.messageId, associationRevision: 1 })) });
  assert.equal(selectedMessage(batchMessages[2]), null);
  assert.equal((await call({ schemaVersion: 1, ...batchReceipt.linked[1], entityId: person.entityId, historyId: batch.historyId }, readMessenger)).text,
    'Fictional message 2');
  const split = { ...linkSender, ...batchMessages[1], entityId: established.entityId, entityRevision: 3,
    expectedRevision: 1, logicalOperationId: 'correct-reviewed-batch-message' };
  assert.equal((await call(split)).associationRevision, 2);
  metadata.close();
  metadata = openCommandCenterMetadataService({ stateDir, capabilities: { notes: true } });
  messengerCurrent = false;
  assert.deepEqual(await call({ ...batch, messages: [...batch.messages].reverse() }), batchReceipt);
  assert.equal(selectedMessage(batchMessages[1]).entityId, established.entityId);
  assert.equal((await call({ ...batch, messages: batchMessages })).code, 'conflict');

  messengerCurrent = true;
  const crowdedMessages = Array.from({ length: 52 }, (_, index) => ({
    ...originalMessenger, messageId: 'cc-messenger-history-' + index.toString(16).padStart(64, '0'),
    timestamp: index < 50 ? '2026-12-05T02:00:00Z' : '2026-12-04T02:00:00Z'
  }));
  for (const message of crowdedMessages) messengerOriginals.set(message.messageId, message);
  for (let offset = 0; offset < crowdedMessages.length; offset += 10) {
    const selected = crowdedMessages.slice(offset, offset + 10).map(({ messageId, messageRevision }) => ({ messageId, messageRevision }));
    const receipt = await call({ ...batch, logicalOperationId: 'fixture-crowded-messenger-' + offset, messages: selected });
    assert.equal(receipt.linked.length, selected.length);
  }
  const crowdedFiles = [];
  for (let index = 0; index < 52; index++) {
    const referenceId = 'crowded-file-' + index.toString().padStart(2, '0');
    const file = { topicId: 'fixture-topic', referenceId, path: referenceId + '.pdf', observedRevision: documentRevision };
    crowdedFiles.push(file);
    filedDocuments.set(referenceId, file);
    metadata.createSourceReference({ version: 1, referenceId, topicId: file.topicId, sourceSystem: 'obsidian',
      sourceKind: 'document', externalSourceId: '/fictional/' + file.path, observedRevision: file.observedRevision });
    const receipt = await call({ schemaVersion: 1, action: 'filed-document-issuer', logicalOperationId: 'link-' + referenceId, ...file,
      entityId: established.entityId, entityRevision: 3, expectedRevision: null, documentKind: 'invoice',
      documentDate: index < 50 ? '2026-12-05' : '2026-12-04' });
    assert.equal(receipt.associationRevision, 1);
  }

  const timeline = { schemaVersion: 1, limit: 1, entityId: person.entityId, filter: { kind: 'message', since: '2026-12-04' } };
  const companyTimeline = { ...timeline, entityId: established.entityId, filter: { kind: 'invoice', since: '2026-12-04' } };
  const firstPage = await call(timeline, readHistory);
  assert.ok(firstPage.cursor);
  messengerOriginals.delete(crowdedMessages[0].messageId);
  crowdedFiles[0].removed = true;
  assert.equal((await call({ ...timeline, cursor: firstPage.cursor }, readHistory)).code, 'conflict');
  for (const [query, source] of [[timeline, 'messenger'], [companyTimeline, 'filed-documents']]) {
    const shortened = await call(query, readHistory);
    assert.deepEqual(shortened.coverage.find(entry => entry.source === source), {
      source, scope: 'confirmed-links', visibleCount: 47, from: '2026-12-05', through: '2026-12-05', limited: true
    });
    const older = await call({ ...query, filter: { ...query.filter, until: '2026-12-04' } }, readHistory);
    assert.deepEqual(older.coverage.find(entry => entry.source === source), {
      source, scope: 'confirmed-links', visibleCount: 2, from: '2026-12-04', through: '2026-12-04', limited: true
    });
    const onlyDay = { ...query, limit: 12, filter: { ...query.filter, source, since: '2026-12-05', until: '2026-12-05' } };
    let page = await call(onlyDay, readHistory);
    assert.equal(page.coverage.length, 1);
    assert.equal(page.cursor.sourceOffset, 0);
    const firstPageCursor = page.cursor;
    const originals = [];
    while (true) {
      originals.push(...page.rows);
      if (page.cursor === null) break;
      assert.ok(originals.length <= 49);
      page = await call({ ...onlyDay, cursor: page.cursor }, readHistory);
    }
    assert.equal(originals.length, 49);
    assert.equal(new Set(originals.map(row => row.id)).size, 49);
    assert.ok(originals.every(row => row.date === '2026-12-05'));
    const finalOriginal = originals.at(-1);
    assert.ok(source === 'messenger'
      ? (await call({ schemaVersion: 1, ...finalOriginal.messenger }, readMessenger)).text
      : (await call({ schemaVersion: 1, ...finalOriginal.filedDocument }, readDocument)).document);
    const wrongSource = source === 'messenger' ? 'sms' : 'email';
    assert.equal((await call({ ...onlyDay, filter: { ...onlyDay.filter, source: wrongSource }, cursor: firstPageCursor }, readHistory)).code, 'conflict');
  }
  for (const message of crowdedMessages.slice(0, 48)) messengerOriginals.delete(message.messageId);
  const sparse = { ...timeline, filter: { ...timeline.filter, source: 'messenger' } };
  const emptyWindow = await call(sparse, readHistory);
  assert.deepEqual(emptyWindow.rows, []);
  assert.deepEqual(emptyWindow.coverage, [{ source: 'messenger', scope: 'confirmed-links',
    visibleCount: 0, from: null, through: null, limited: true }]);
  assert.equal(emptyWindow.cursor.offset, 0);
  const nextWindow = await call({ ...sparse, cursor: emptyWindow.cursor }, readHistory);
  assert.equal(nextWindow.rows.length, 1);
  assert.equal(nextWindow.cursor.sourceOffset, 48);
  for (const file of crowdedFiles.slice(0, 48)) file.removed = true;
  for (const [query, source] of [[timeline, 'messenger'], [companyTimeline, 'filed-documents']]) {
    for (const filterSource of [undefined, source]) {
      const filter = { kind: query.filter.kind, ...(filterSource ? { source: filterSource } : {}) };
      const readDay = day => call({ ...query, filter: { ...filter, since: day, until: day } }, readHistory);
      const withdrawnOnDay = await readDay('2026-12-05');
      const nothingOnDay = await readDay('2026-12-06');
      const coverage = result => result.coverage.find(entry => entry.source === source);
      if (filterSource) {
        assert.deepEqual(withdrawnOnDay.rows, []);
        assert.deepEqual(coverage(withdrawnOnDay), coverage(nothingOnDay));
        assert.equal(withdrawnOnDay.cursor.sourceOffset, nothingOnDay.cursor.sourceOffset);
      } else {
        assert.equal(coverage(withdrawnOnDay).limited, coverage(nothingOnDay).limited);
      }
    }
  }
  for (const offset of [0, 20, 40]) {
    const smsPage = await call({ schemaVersion: 1, offset, snapshotRevision: multi.snapshotRevision }, listSms);
    for (const item of smsPage.items.slice(0, Math.min(20, 50 - offset))) {
      const receipt = await call({ ...smsIntent, ...selectors(item), logicalOperationId: 'fixture-crowded-sms-' + item.messageId });
      assert.equal(receipt.associationRevision, 1);
    }
  }
  for (let index = 0; index < 50; index++) {
    const observed = { ...source, sourceExternalId: 'fixture-crowded-email-' + index };
    recordIntakeSourcePlan(metadata, { ...observed, checkpoint: 'fictional-page', observedAt: at, processorVersion: 'fictional-v1',
      retainedNoteRevision: 'note-v1', acceptedExtraction: { schemaVersion: 1, proposedTopic: 'Fixture Topic',
        notePath: 'Inbox/quote.md', knowledgeMarkdown: 'Fictional email note', obligations: [] },
      outcomes: [{ outcomeId: 'retained', kind: 'information' }] });
    recordIntakeOutcome(metadata, { ...observed, outcomeId: 'retained', kind: 'information', status: 'quiet', summary: 'Fixture note',
      topicId: 'fixture-topic', sourceReferenceId: 'fixture-note', sourcePath: 'Inbox/quote.md', sourceReferenceVersion: 'note-v1', recordedAt: at });
    const receipt = await call({ ...sender, sourceExternalId: observed.sourceExternalId, logicalOperationId: observed.sourceExternalId });
    assert.equal(receipt.associationRevision, 1);
  }
  for (const source of ['email', 'sms']) {
    const query = { ...messengerHistoryInput, limit: 12, filter: { source, kind: 'message' } };
    let page = await call(query, readHistory);
    const originalIds = new Set();
    for (let index = 0; index < 5; index++) {
      assert.equal(page.coverage[0].source, source);
      for (const row of page.rows) {
        assert.ok(row[source]);
        originalIds.add(row.id);
      }
      if (index < 4) page = await call({ ...query, cursor: page.cursor }, readHistory);
    }
    assert.equal(page.cursor, null);
    assert.equal(originalIds.size, source === 'email' ? 50 : 51, source);
  }
  const personal = await call({ ...sender, sourceExternalId: suggestionSource.sourceExternalId,
    noteRevision: suggestionNote.observedRevision, logicalOperationId: 'fixture-confirm-personal-sender' });
  assert.equal(personal.entityId, person.entityId);
  serveGraph = () => Response.json(message);
  serveAttachment = attachmentId => Response.json({ ...file, id: attachmentId, contentBytes: bytes.toString('base64') });
  const otherQuote = { ...quote, attachmentId: 'same-filename-different-id', logicalOperationId: 'fixture-confirm-second-quote',
    entityId: nextCompany.entityId, entityRevision: 1 };
  const secondQuote = await call(otherQuote);
  assert.equal(secondQuote.quoteRevision, 1);
  const companyMessages = { ...withCopy, filter: { source: 'email', kind: 'message' } };
  const companyEmailRows = (await call(companyMessages, readHistory)).rows;
  assert.equal(companyEmailRows.length, 1, 'two independent confirmations do not duplicate a message');
  assert.equal(companyEmailRows[0].email.quoteContext, true);
  assert.deepEqual(await call({ schemaVersion: 1, ...companyEmailRows[0].email, includeOriginal: true }, readEmail), available);
  assert.equal(metadata.getEmailSenderAssociation(suggestionSource).entityId, person.entityId);
  assert.equal((await call({ ...otherQuote, quoteId: secondQuote.quoteId, expectedRevision: 1, entityId: established.entityId,
    entityRevision: 3, logicalOperationId: 'fixture-correct-second-quote' })).quoteRevision, 2);
  const companySenderRows = (await call({ ...companyMessages, entityId: established.entityId }, readHistory)).rows;
  assert.deepEqual(companySenderRows.map(row => row.email), [{
    entityId: established.entityId, sourceExternalId: original.sourceExternalId, sourceVersion: original.sourceVersion
  }]);
  const companyLink = { ...sender, action: 'email-company', sourceExternalId: suggestionSource.sourceExternalId,
    noteRevision: suggestionNote.observedRevision, entityId: nextCompany.entityId, entityRevision: 1,
    expectedRevision: null, logicalOperationId: 'fixture-company-link-no-quote' };
  const priorCompanyRows = (await call(companyMessages, readHistory)).rows;
  assert.equal(priorCompanyRows.some(row => row.email.sourceExternalId === companyLink.sourceExternalId), false);
  assert.equal((await call({ ...companyLink, entityId: person.entityId, entityRevision: person.entityRevision })).code, 'conflict');
  assert.equal((await call({ ...companyLink, noteRevision: 'different-fictional-note' })).code, 'conflict');
  let check = 0;
  beforeStatus = () => { if (++check === 2) current = false; };
  assert.equal((await call(companyLink)).code, 'unauthenticated');
  beforeStatus = undefined;
  current = true;
  assert.equal(metadata.getEmailCompanyAssociation(suggestionSource), null);
  assert.equal(metadata.getOperation(companyLink.logicalOperationId), null);
  const companyReceipt = await call(companyLink);
  assert.deepEqual(companyReceipt, { entityId: nextCompany.entityId, associationRevision: 1 });
  assert.equal((await call({ ...companyLink, logicalOperationId: 'duplicate-company-link' })).code, 'conflict');
  const timelineRow = (await call(companyMessages, readHistory)).rows.find(row => row.email.companyRevision === 1);
  const companyRead = { schemaVersion: 1, ...timelineRow.email, includeOriginal: true };
  assert.equal(companyRead.sourceExternalId, companyLink.sourceExternalId);
  assert.equal(timelineRow.date, '2026-12-03');
  serveGraph = () => Response.json(nextMessage);
  const readBusiness = await call(companyRead, readEmail);
  assert.equal(readBusiness.original.text, nextMessage.body.content);
  assert.deepEqual((await call({ schemaVersion: 1, ...suggestionNote, includeOriginal: true }, reviewEmail)).company,
    { entityId: nextCompany.entityId, revision: 1 });
  assert.equal(metadata.getEmailSenderAssociation(suggestionSource).entityId, person.entityId);
  assert.equal((await call({ ...companyRead, companyRevision: undefined }, readEmail)).code, 'not-found');
  const correctedCompany = { ...companyLink, entityId: established.entityId, entityRevision: 3,
    expectedRevision: 1, logicalOperationId: 'fixture-correct-company-link' };
  assert.equal((await call({ ...correctedCompany, logicalOperationId: companyLink.logicalOperationId })).code, 'conflict');
  const correctionReceipt = await call(correctedCompany);
  assert.deepEqual(correctionReceipt, { entityId: established.entityId, associationRevision: 2 });
  assert.equal((await call(companyRead, readEmail)).code, 'not-found');
  assert.equal((await call({ ...companyRead, entityId: established.entityId }, readEmail)).code, 'not-found');
  metadata.close();
  metadata = openCommandCenterMetadataService({ stateDir, capabilities: { notes: true } });
  assert.deepEqual(await call(companyLink), companyReceipt);
  assert.deepEqual(await call(correctedCompany), correctionReceipt);
  assert.deepEqual(await call({ ...companyRead, entityId: established.entityId, companyRevision: 2 }, readEmail), readBusiness);
  assert.equal(metadata.getEmailSenderAssociation(suggestionSource).entityId, person.entityId);
  assert.equal(metadata.getEntityQuote({ entityId: established.entityId, quoteId: secondQuote.quoteId }).quoteRevision, 2);
  const dualRole = { ...companyLink, ...original, entityId: established.entityId, entityRevision: 3,
    outcomeId: sender.outcomeId, noteRevision: sender.noteRevision, logicalOperationId: 'fixture-company-already-sender' };
  assert.equal((await call(dualRole)).associationRevision, 1);
  const bothRoles = (await call({ ...companyMessages, entityId: established.entityId }, readHistory)).rows;
  assert.equal(bothRoles.filter(row => row.email.sourceExternalId === original.sourceExternalId).length, 1);
  assert.equal(bothRoles.find(row => row.email.sourceExternalId === original.sourceExternalId).email.companyRevision, undefined);
  client.connect.scopes = ['operator.read'];
  assert.equal((await call(relink)).code, 'unauthenticated');
});

test('an existing schema-9 store can establish an Entity after a forward migration while retaining its Topic', async t => {
  const stateDir = await mkdtemp(join(tmpdir(), 'fictional-entity-upgrade-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const filename = resolveCommandCenterDatabasePath(stateDir);
  await mkdir(dirname(filename), { recursive: true });
  const db = new DatabaseSync(filename);
  try {
    db.exec(metadataSchemaV9Sql);
    const at = '2026-12-01T00:00:00.000Z';
    db.prepare('INSERT INTO topics (topic_id, para_category, lifecycle, revision, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run('fixture-topic', 'project', 'active', 0, 'Fixture', at, at);
  } finally {
    db.close();
  }
  const metadata = openCommandCenterMetadataService({ stateDir });
  try {
    assert.equal(metadata.getOperatingStatus().schemaVersion, 10);
    assert.equal(metadata.getTopic('fixture-topic').name, 'Fixture');
    const input = { schemaVersion: 1, action: 'establish', logicalOperationId: 'migrated-entity',
      knowledge: { kind: 'person', agentId: 'main', vaultId: 'fixture-vault', recordId: 'fixture-person', revision: 1, hash: 'b'.repeat(64) } };
    const runtime = { principalId: 'fictional-operator', assertCurrent() {} };
    const result = metadata.commitEntityIdentity(input, runtime);
    assert.equal(result.entityRevision, 1);
    assert.deepEqual(metadata.reconcileEntityIdentity(input, runtime), result);
  } finally {
    metadata.close();
  }
});
