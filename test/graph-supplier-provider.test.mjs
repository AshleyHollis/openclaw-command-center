import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createGraphMailboxTransport } from '../src/open-loops/graph-mailbox-transport.mjs';
import { createGraphMailboxReader } from '../src/open-loops/graph-mailbox-reader.mjs';
import { createGraphSupplierProvider, outlookMailboxGrantRevision } from '../src/open-loops/graph-supplier-provider.mjs';
import { createSupplierOutbound, reviewSupplierOutbound } from '../src/open-loops/supplier-outbound.mjs';
import { createTopicMailbox } from '../src/open-loops/topic-mailbox.mjs';
import { openCommandCenterMetadataService } from '../src/metadata/service.mjs';
import { revisionForBytes } from '../src/sources/reference.mjs';

const principalId = 'fictional-operator';
const topicId = 'fictional-supplier-topic';
const grant = { id: 'fictional-outlook', principalId, topicIds: [topicId], mailboxId: 'fictional-account',
  name: 'Example Outlook', accessTokenFile: 'fictional-credential-source', allowSend: true, folders: [{ id: 'InboxFixture', name: 'Example inbox' }] };
const sendAfter = '2026-10-05T01:00:00.000Z';
const acceptedAt = '2026-10-05T01:25:00.000Z';
const sendBefore = '2026-10-05T02:00:00.000Z';
const reviewAt = '2026-10-08T01:00:00.000Z';
const internetId = '<fictional-sent@example.test>';
const initial = { topicId, expectedTopicRevision: 0, kind: 'supplier-email', provider: 'microsoft-graph', mailboxBinding: grant.id,
  recipient: 'supplier@example.test', subject: 'Fictional pump quote request', body: 'Please quote the fictional replacement pump.',
  sendAfter, sendBefore, reviewAt, attachments: [] };

function fixture(readAttachment, expected = initial) {
  let sentItem;
  let visible = [];
  let dispatches = 0;
  let grants = [grant];
  let checkAccount = () => {};
  let checkInbox = () => {};
  let confirmationAvailable = true;
  let checkConfirmation = () => {};
  let sentBytes;
  const inbox = { id: 'FictionalReply', changeKey: 'ReplyV1', parentFolderId: 'InboxFixture',
    receivedDateTime: '2026-10-06T05:00:00Z', lastModifiedDateTime: '2026-10-06T05:10:00Z', subject: 'Update on the pump quote',
    from: { emailAddress: { address: initial.recipient } }, body: { contentType: 'text', content: 'We are preparing your quote.' },
    internetMessageHeaders: [{ name: 'In-Reply-To', value: internetId }] };
  const confirmation = { ...inbox, id: 'FictionalConfirmation', changeKey: 'ConfirmationV1', subject: 'Confirmed quote EX-42',
    body: { contentType: 'text', content: 'We confirm quote EX-42 for AUD $360.00.' } };
  const options = { loadAccessToken: async () => 'demo-seven', async fetchGraph(url, request) {
    assert.equal(url.origin, 'https://graph.microsoft.com');
    assert.equal(request.redirect, 'error');
    if (url.pathname === '/v1.0/me') { await checkAccount(); return Response.json({ id: grant.mailboxId }); }
    if (url.pathname === '/v1.0/me/sendMail') {
      assert.equal(request.method, 'POST');
      dispatches++;
      const { message } = JSON.parse(request.body);
      assert.deepEqual(message.toRecipients, [{ emailAddress: { address: initial.recipient } }]);
      assert.equal(message.subject, expected.subject);
      assert.equal(message.body.content, expected.body);
      assert.equal(message.internetMessageHeaders.length, 1);
      assert.equal(message.internetMessageHeaders[0].name, 'x-command-center-delivery');
      sentItem = { id: 'FictionalSent', changeKey: 'FixtureV1', internetMessageId: internetId, sentDateTime: acceptedAt,
        ...message, isDraft: false, hasAttachments: Boolean(message.attachments?.length), ccRecipients: [], bccRecipients: [] };
      sentBytes = message.attachments?.map(item => Buffer.from(item.contentBytes, 'base64')) ?? [];
      throw new Error('Fictional provider accepted the send before the response was lost.');
    }
    assert.equal(request.method, 'GET');
    if (url.pathname === '/v1.0/me/mailFolders/InboxFixture/messages/FictionalReply') {
      await checkInbox();
      return Response.json(inbox);
    }
    if (url.pathname === '/v1.0/me/mailFolders/InboxFixture/messages/FictionalConfirmation') {
      await checkConfirmation();
      return confirmationAvailable ? Response.json(confirmation) : new Response(null, { status: 404 });
    }
    if (url.pathname === '/v1.0/me/mailFolders/sentitems/messages/FictionalSent') return Response.json(visible[0]);
    if (url.pathname.endsWith('/FictionalSent/attachments')) return Response.json({ value: (visible[0]?.attachments ?? []).map((item, index) =>
      ({ '@odata.type': item['@odata.type'], id: `Attachment${index}`, name: item.name, isInline: false })) });
    if (url.pathname.endsWith('/$value')) {
      const [id] = url.pathname.split('/').slice(-2);
      return new Response(sentBytes[Number(id.slice('Attachment'.length))]);
    }
    assert.equal(url.pathname, '/v1.0/me/mailFolders/sentitems/messages');
    assert.match(url.searchParams.get('$filter'), /sentDateTime ge/);
    assert.ok(url.searchParams.get('$filter').includes(expected.subject));
    return Response.json({ value: visible });
  } };
  const reader = createGraphMailboxReader(options);
  const provider = createGraphSupplierProvider({ getBindings: () => grants, transport: createGraphMailboxTransport(options), readAttachment, mailboxReader: reader });
  return { provider, reader, grantReader: () => grants, updateInbox: fields => Object.assign(inbox, fields),
    updateConfirmation: fields => Object.assign(confirmation, fields),
    removeConfirmation: () => { confirmationAvailable = false; },
    checkConfirmation: handler => { checkConfirmation = handler; },
    dispatches: () => dispatches, chooseSent: choose => { visible = choose(sentItem); },
    setSentBytes: value => { sentBytes = value; },
    setGrants: value => { grants = value; }, checkAccount: handler => { checkAccount = handler; },
    checkInbox: handler => { checkInbox = handler; } };
}

test('sends an acceptance email only for the reviewed Outlook quote and waits for the supplier', { timeout: 15000 }, () => database(async (store, reopen) => {
  const quoteEmail = { scope: { accountBinding: grant.id, folders: ['InboxFixture'], sinceUtc: '2026-10-04T00:00:00Z',
    beforeUtc: '2026-10-06T00:00:00Z', maxMessages: 5, batchKind: 'canary' }, externalId: 'FictionalReply',
    version: 'QuoteV1', reference: 'EX-42', expiresAt: sendBefore, cents: 36_000 };
  const draft = { ...initial, subject: 'Acceptance of fictional quote EX-42', body: 'I accept quote EX-42 for AUD $360.00. Please confirm the next steps.', quoteEmail };
  const graph = fixture(undefined, draft);
  graph.updateInbox({ changeKey: 'QuoteV1', receivedDateTime: '2026-10-04T15:00:00Z', subject: 'Fictional quote EX-42',
    body: { contentType: 'text', content: 'The quoted amount is AUD $360.00.' } });
  const { approved, input } = operation(graph, draft);
  const workflow = () => createSupplierOutbound({ metadata: store(), provider: graph.provider, clock: () => acceptedAt });
  const authority = action => ({ principalId, isCurrent: intent => graph.provider.authorize(intent, action) });
  await graph.provider.verifyQuoteEmail(approved, () => {});
  graph.updateInbox({ changeKey: 'QuoteV2' });
  await assert.rejects(workflow().send(input, authority('send')), { code: 'not-applied' });
  assert.equal(graph.dispatches(), 0);
  assert.equal(store().getOperation(approved.operationId), null);
  graph.updateInbox({ changeKey: 'QuoteV1', subject: 'Fictional quote EX-421' });
  await assert.rejects(graph.provider.verifyQuoteEmail(approved, () => {}), { code: 'not-applied' });
  graph.updateInbox({ subject: 'Fictional quote EX-42' });
  const replacement = [{ ...grant, folders: [{ id: 'OtherFixture', name: 'Example other folder' }] }];
  graph.checkInbox(() => graph.setGrants(replacement));
  await assert.rejects(workflow().send(input, authority('send')), { code: 'outbound-authority-revoked' });
  assert.equal(graph.dispatches(), 0);
  assert.equal(store().getOperation(approved.operationId), null);
  graph.checkInbox(() => {});
  graph.setGrants([grant]);
  assert.equal((await workflow().send(input, authority('send'))).status, 'unknown');
  reopen();
  const duplicate = operation(graph, { ...draft, subject: 'Revised email for the same exact quote' });
  await assert.rejects(workflow().send(duplicate.input, authority('send')), { code: 'outbound-quote-claimed' });
  graph.chooseSent(item => [item]);
  graph.setGrants(replacement);
  const result = await workflow().reconcile(input, authority('reconcile'));
  graph.setGrants([grant]);
  assert.equal(result.receipt.outcome, 'sent');
  assert.equal(store().getOpenLoop(result.loopId).state, 'waiting');
  assert.deepEqual(store().listConfirmedSupplierPurchases(topicId, () => {}), []);
  const mailbox = () => createTopicMailbox({ reader: graph.reader, getBindings: graph.grantReader, metadata: store(), topicId,
    principalId, current: () => {} });
  const scope = { ...quoteEmail.scope, beforeUtc: '2026-10-08T00:00:00Z' };
  const message = { externalId: 'FictionalConfirmation', version: 'ConfirmationV1' };
  const review = await mailbox().review({ scope, message });
  assert.deepEqual(review.matchedRequest.quote, { reference: 'EX-42', cents: 36_000 });
  const record = { scope, message, reviewDigest: review.reviewDigest, topicRevision: review.topicRevision,
    outcome: { kind: 'quote-confirmed', amount: 36_000, paymentOn: '2026-10-21' } };
  await assert.rejects(mailbox().record({ ...record, outcome: { ...record.outcome, amount: 35_000 } }), { code: 'not-applied' });
  graph.updateConfirmation({ from: { emailAddress: { address: 'different@example.test' } } });
  assert.equal((await mailbox().review({ scope, message })).matchedRequest, undefined);
  await assert.rejects(mailbox().record(record), { code: 'conflict' });
  graph.updateConfirmation({ from: { emailAddress: { address: initial.recipient } }, subject: 'We confirm EX-421',
    body: { contentType: 'text', content: 'We confirm EX-421 for AUD $360.00.' } });
  assert.equal((await mailbox().review({ scope, message })).matchedRequest.quote, undefined);
  graph.updateConfirmation({ subject: 'We confirm EX-42', changeKey: 'ConfirmationV2',
    body: { contentType: 'text', content: 'We confirm EX-42 for AUD $360.00.' } });
  await assert.rejects(mailbox().record(record), { code: 'conflict' });
  const revisedMessage = { ...message, version: 'ConfirmationV2' };
  const revised = await mailbox().review({ scope, message: revisedMessage });
  const finance = store().createTopic({ topicId: 'fictional-household-finances', name: 'Fictional Household', paraCategory: 'area', lifecycle: 'active' });
  const financeTarget = { topicId: finance.topicId, revision: finance.revision };
  const confirmed = { ...record, message: revisedMessage, reviewDigest: revised.reviewDigest, outcome: { ...record.outcome, financeTarget } };
  await assert.rejects(mailbox().record({ ...confirmed, outcome: { ...confirmed.outcome,
    financeTarget: { ...financeTarget, revision: finance.revision + 1 } } }), { code: 'conflict' });
  assert.equal(store().getOpenLoop(result.loopId).state, 'waiting');
  assert.deepEqual(store().listConfirmedSupplierPurchases(finance.topicId, () => {}), []);
  let confirmationReads = 0;
  const retryReading = Promise.withResolvers();
  const finishRead = Promise.withResolvers();
  graph.checkConfirmation(() => {
    confirmationReads += 1;
    if (confirmationReads === 1) return retryReading.promise;
    retryReading.resolve();
    return finishRead.promise;
  });
  const recording = mailbox().record(confirmed);
  const retry = mailbox().record(confirmed);
  const first = await recording;
  assert.equal(first.disposition, 'inserted');
  graph.removeConfirmation();
  finishRead.resolve();
  assert.deepEqual(await retry, { ...first, disposition: 'duplicate' });
  assert.equal(store().getOpenLoop(result.loopId).state, 'resolved');
  reopen();
  await assert.rejects(mailbox().review({ scope, message: revisedMessage }), { code: 'not-found' });
  graph.checkAccount(() => assert.fail('A committed confirmation replay contacted Outlook'));
  const topicBeforeRetry = store().getTopic(topicId);
  store().setTopicName({ topicId, name: 'Renamed fictional supplier Topic', expectedRevision: topicBeforeRetry.revision, updatedAt: reviewAt });
  assert.deepEqual(await mailbox().record(confirmed), { ...first, disposition: 'duplicate' });
  graph.setGrants(replacement);
  await assert.rejects(mailbox().record(confirmed), { code: 'unauthenticated' });
  graph.setGrants([grant]);
  await assert.rejects(mailbox().record({ ...confirmed, reviewDigest: 'a'.repeat(64) }), { code: 'conflict' });
  await assert.rejects(mailbox().record({ ...confirmed, scope: { ...scope, maxMessages: 4 } }), { code: 'conflict' });
  await assert.rejects(mailbox().record({ ...confirmed, outcome: { ...confirmed.outcome, paymentOn: '2026-10-22' } }), { code: 'conflict' });
  await assert.rejects(mailbox().record({ ...confirmed, outcome: record.outcome }), { code: 'conflict' });
  assert.deepEqual(store().listConfirmedSupplierPurchases(topicId, () => {}), []);
  assert.deepEqual(store().listConfirmedSupplierPurchases(finance.topicId, () => {}), [{ id: approved.operationId, title: draft.subject,
    cents: 36_000, currency: 'AUD', paymentOn: '2026-10-21', quoteId: 'EX-42', quoteRevision: 'QuoteV1', receiptId: first.observationId,
    sourceLoopId: result.loopId, sourceTopicId: topicId }]);
  const link = { topicId, principalId, attachment: { agent: 'fictional-agent', vault: 'fictional-vault', id: 'fictional-research',
    path: 'fictional-research.json', sha256: 'a'.repeat(64) }, assetIndex: 1, expectedRevision: 0, expectedTopicRevision: store().getTopic(topicId).revision,
    purchaseId: approved.operationId, quoteRevision: 'QuoteV1', logicalOperationId: randomUUID() };
  const verified = () => {};
  const saveLink = (request, verify = verified) => store().saveResearchEquipmentLink(request, () => {}, verify);
  await assert.rejects(saveLink({ ...link, quoteRevision: 'QuoteV2' }), { code: 'not-applied' });
  await assert.rejects(saveLink({ ...link, principalId: 'fictional-visitor' }), { code: 'not-applied' });
  let current = true;
  await assert.rejects(store().saveResearchEquipmentLink(link, () => {
    if (!current) throw new Error('Fictional grant revoked');
  }, async () => { current = false; }), /grant revoked/);
  assert.deepEqual(store().listResearchEquipmentLinks(link, () => {}).links, []);
  const firstLink = await saveLink(link);
  await assert.rejects(saveLink({ ...link, logicalOperationId: randomUUID() }), { code: 'conflict' });
  reopen();
  assert.deepEqual(store().listResearchEquipmentLinks(link, () => {}).links, [firstLink]);
  assert.deepEqual(await saveLink(link, () => assert.fail('A committed receipt replay must not reread the original')), firstLink);
  await assert.rejects(saveLink({ ...link, assetIndex: 2 }), { code: 'conflict' });
  const replaced = { ...link, attachment: { ...link.attachment, sha256: 'b'.repeat(64) } };
  assert.deepEqual(store().listResearchEquipmentLinks(replaced, () => {}).links, []);
  const unlink = { ...link, logicalOperationId: randomUUID(), expectedRevision: firstLink.revision, purchaseId: null, quoteRevision: null };
  assert.deepEqual(await saveLink(unlink), { assetIndex: 1, revision: 2, purchaseId: null, quoteRevision: null });
  assert.equal(store().listConfirmedSupplierPurchases(finance.topicId, () => {}).length, 1);
  assert.equal(graph.dispatches(), 1);
}));

function operation(fixture, draft = initial) {
  const approved = reviewSupplierOutbound(fixture.provider.bindReview(draft, principalId), { principalId, logicalOperationId: randomUUID() });
  return { approved, input: { draft: approved.draft, operationId: approved.operationId, approvedDigest: approved.intentDigest } };
}

async function database(fn) {
  const dir = await mkdtemp(path.join(tmpdir(), 'life-graph-send-'));
  const open = () => openCommandCenterMetadataService({ stateDir: dir, capabilities: { notes: true } });
  let metadata = open();
  try {
    metadata.createTopic({ topicId, name: 'Fictional supplier', paraCategory: 'project', lifecycle: 'active' });
    await fn(() => metadata, () => { metadata.close(); metadata = open(); });
  } finally { metadata.close(); await rm(dir, { recursive: true, force: true }); }
}

test('recovers one exact Outlook send from Sent Items and links an exact reply to the original Waiting case', () => database(async (store, reopen) => {
  const graph = fixture();
  const workflow = () => createSupplierOutbound({ metadata: store(), provider: graph.provider, clock: () => acceptedAt });
  const authority = action => ({ principalId, isCurrent: intent => graph.provider.authorize(intent, action) });
  const { input } = operation(graph);
  const before = await workflow().send(input, authority('send'));
  assert.equal(before.status, 'unknown');
  assert.deepEqual(store().listOpenLoops(), []);
  reopen();
  assert.equal((await workflow().send(input, authority('send'))).status, 'unknown');
  const secondWindow = operation(graph, { ...initial, sendBefore: '2026-10-05T03:00:00.000Z' });
  await assert.rejects(workflow().send(secondWindow.input, authority('send')), { code: 'outbound-recovery-required' });
  assert.equal((await workflow().reconcile(input, authority('reconcile'))).status, 'unknown');
  graph.chooseSent(item => [{ ...item, subject: 'Different subject' }]);
  assert.equal((await workflow().reconcile(input, authority('reconcile'))).status, 'unknown');
  graph.chooseSent(item => [item, { ...item, id: 'SecondSent' }]);
  assert.equal((await workflow().reconcile(input, authority('reconcile'))).status, 'unknown');
  graph.chooseSent(item => [item]);
  graph.setGrants([{ ...grant, allowSend: false }]);
  const verified = await workflow().reconcile(input, authority('reconcile'));
  assert.equal(verified.status, 'applied');
  assert.equal(verified.receipt.internetMessageId, internetId);
  assert.equal(graph.dispatches(), 1);
  const loop = store().getOpenLoop(verified.loopId);
  assert.equal(loop.state, 'waiting');
  assert.equal(loop.reviewAt, reviewAt);
  assert.equal(store().getQuietAttentionInbox({ now: reviewAt }).attention[0].loop.loopId, loop.loopId);
  assert.equal(store().findOutlookSupplierReply({ topicId, principalId, mailboxGrant: outlookMailboxGrantRevision(grant),
    inReplyTo: internetId, sender: 'other@example.test' }, () => {}), undefined);

  const mailbox = createTopicMailbox({ reader: graph.reader, getBindings: graph.grantReader, metadata: store(), topicId, principalId, current() {} });
  const exact = { scope: { accountBinding: grant.id, folders: ['InboxFixture'], sinceUtc: '2026-10-05T00:00:00Z',
    beforeUtc: '2026-10-09T00:00:00Z', maxMessages: 5, batchKind: 'canary' }, message: { externalId: 'FictionalReply', version: 'ReplyV1' } };
  const preview = await mailbox.review(exact);
  assert.equal(preview.matchedRequest.subject, initial.subject);
  const linked = await mailbox.record({ ...exact, reviewDigest: preview.reviewDigest, topicRevision: preview.topicRevision,
    outcome: { kind: 'support-waiting', caseId: null } });
  assert.equal(linked.loopId, loop.loopId);
  assert.equal(store().listOpenLoops().length, 1);
  assert.equal(store().getOpenLoop(loop.loopId).evidenceObservationIds.length, 2);
}));

test('denies a reassigned Outlook account and a send grant revoked during delegated mailbox verification', () => database(async store => {
  const graph = fixture();
  const { input } = operation(graph);
  const workflow = createSupplierOutbound({ metadata: store(), provider: graph.provider, clock: () => acceptedAt });
  const authority = { principalId, isCurrent: intent => graph.provider.authorize(intent, 'send') };
  graph.setGrants([{ ...grant, mailboxId: 'fictional-replacement-account' }]);
  await assert.rejects(workflow.send(input, authority), { code: 'outbound-authority-revoked' });
  graph.setGrants([grant]);
  graph.checkAccount(() => graph.setGrants([{ ...grant, allowSend: false }]));
  await assert.rejects(workflow.send(input, authority), { code: 'outbound-authority-revoked' });
  assert.equal(graph.dispatches(), 0);
  assert.deepEqual(store().listOpenLoops(), []);
}));

test('rejects a changed attachment before submission and recovers only a byte-matching sent copy', () => database(async (store, reopen) => {
  const original = Buffer.from([0, 10, 255, 131, 0, 200]);
  const revision = revisionForBytes(original);
  const attachment = { referenceId: 'fictional-pump-file', name: 'Example pump manual.pdf', revision };
  store().createSourceReference({ version: 1, referenceId: attachment.referenceId, topicId, sourceKind: 'document',
    sourceSystem: 'obsidian', externalSourceId: 'fictional-pump-source', observedRevision: revision });
  let currentBytes = Buffer.from('Fictional changed file.');
  const graph = fixture(async (topic, item, sizeLimit) => {
    assert.equal(topic, topicId);
    assert.deepEqual(item, attachment);
    assert.equal(sizeLimit, 2 * 1024 * 1024);
    return currentBytes;
  });
  const workflow = () => createSupplierOutbound({ metadata: store(), provider: graph.provider, clock: () => acceptedAt });
  const authority = action => ({ principalId, isCurrent: intent => graph.provider.authorize(intent, action) });
  const { input, approved } = operation(graph, { ...initial, attachments: [attachment] });
  await assert.rejects(workflow().send(input, authority('send')), { code: 'not-applied' });
  assert.equal(graph.dispatches(), 0);
  assert.equal(store().getOperation(approved.operationId), null);

  currentBytes = original;
  assert.equal((await workflow().send(input, authority('send'))).status, 'unknown');
  graph.chooseSent(item => {
    assert.deepEqual(Buffer.from(item.attachments[0].contentBytes, 'base64'), original);
    assert.equal(item.attachments[0].name, attachment.name);
    return [item];
  });
  assert.doesNotMatch(JSON.stringify(store().getOperation(approved.operationId)), new RegExp(original.toString('base64')));
  reopen();
  graph.setSentBytes([Buffer.from('Wrong bytes with the same name')]);
  assert.equal((await workflow().reconcile(input, authority('reconcile'))).status, 'unknown');
  graph.setSentBytes([original]);
  assert.equal((await workflow().reconcile(input, authority('reconcile'))).status, 'applied');
  assert.equal(graph.dispatches(), 1);
}));
