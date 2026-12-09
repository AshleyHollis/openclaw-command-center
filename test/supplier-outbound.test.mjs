import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createSupplierOutbound, reviewSupplierOutbound } from '../src/open-loops/supplier-outbound.mjs';
import { createScopedMailboxIntake } from '../src/open-loops/scoped-mailbox-intake.mjs';
import { projectCapacityWorkspace } from '../src/open-loops/capacity-workspace.mjs';
import { appointmentIntroduction } from '../src/open-loops/appointment-call.mjs';
import { openCommandCenterMetadataService } from '../src/metadata/service.mjs';

const topicId = 'fictional-supplier-topic';
const principalId = 'fictional-operator';
const acceptedAt = '2026-10-20T03:00:00.000Z';
const draft = { topicId, expectedTopicRevision: 1, kind: 'supplier-email', provider: 'fictional-mail', mailboxBinding: 'fictional-account',
  recipient: 'quotes@example.invalid', subject: 'Request a fictional quote', body: 'Please quote for the fictional equipment.',
  sendAfter: '2026-10-20T00:00:00.000Z', sendBefore: '2026-10-21T00:00:00.000Z', reviewAt: '2026-10-28T00:00:00.000Z' };

function approve(input, operationId = 'fictional-approved-request') {
  const review = reviewSupplierOutbound(input, { principalId, logicalOperationId: operationId });
  return { operationId, draft: review.draft, approvedDigest: review.intentDigest };
}

async function fixture(run) {
  const root = await mkdtemp(path.join(tmpdir(), 'life-outbound-'));
  const options = { stateDir: root, capabilities: { notes: true } };
  let metadata = openCommandCenterMetadataService(options);
  const topic = metadata.createTopic({ topicId, paraCategory: 'project', lifecycle: 'active' });
  const providerDb = new DatabaseSync(path.join(root, 'fictional-provider.sqlite'));
  providerDb.exec('CREATE TABLE dispatches (id TEXT PRIMARY KEY, receipt TEXT NOT NULL)');
  let calls = 0;
  const provider = {
    dispatch(intent, current) {
      calls += 1;
      current();
      const result = { operationId: intent.operationId, intentDigest: intent.intentDigest, provider: intent.draft.provider, outcome: intent.draft.allowedOutcome,
        id: 'fictional-provider-receipt', version: 'fixture-v1', caseId: 'fictional-supplier-case', acceptedAt };
      providerDb.prepare('INSERT INTO dispatches VALUES (?, ?)').run(intent.operationId, JSON.stringify(result));
      return result;
    },
    reconcile(intent) {
      const existing = providerDb.prepare('SELECT receipt FROM dispatches WHERE id = ?').get(intent.operationId);
      return existing ? JSON.parse(existing.receipt) : null;
    }
  };
  const current = { principalId, isCurrent: () => true };
  const create = adapter => createSupplierOutbound({ metadata, provider: adapter ?? provider, clock: () => acceptedAt });
  const reopen = () => { metadata.close(); metadata = openCommandCenterMetadataService(options); return metadata; };
  try { await run({ root, metadata, topic, provider, current, create, reopen, calls: () => calls }); }
  finally { metadata.close(); providerDb.close(); await rm(root, { recursive: true, force: true }); }
}

test('a reviewed request enters Waiting only after a receipt and connects an exact supplier reply to one case', () => fixture(async ({ metadata, topic, provider, current, create, calls }) => {
  const operation = approve({ ...draft, expectedTopicRevision: topic.revision });
  assert.equal(operation.draft.recipient, 'quotes@example.invalid');
  const gate = Promise.withResolvers();
  const entered = Promise.withResolvers();
  const owner = create({ ...provider, async dispatch(intent, beforeEffect) { entered.resolve(); await gate.promise; return provider.dispatch(intent, beforeEffect); } });
  const inProgress = owner.send(operation, current);
  await entered.promise;
  try {
    assert.equal((await owner.send(operation, current)).status, 'unknown');
    await assert.rejects(owner.send(approve(operation.draft, 'different-fictional-operation'), current), { code: 'outbound-recovery-required' });
    const recovering = metadata.inspectSupplierOutbound({ topicId, principalId }, () => {});
    assert.equal(recovering.operationId, operation.operationId);
    assert.equal(metadata.inspectSupplierOutbound({ topicId, principalId: 'another-fictional-operator' }, () => {}), null);
    assert.equal((await owner.reconcile(operation, current)).status, 'unknown');
    assert.equal(metadata.listOpenLoops().length, 0);
  } finally { gate.resolve(); }
  const sent = await inProgress;
  assert.equal(sent.status, 'applied');
  assert.equal(sent.receipt.outcome, 'sent');
  assert.equal(calls(), 1);
  assert.deepEqual(await owner.send(operation, current), sent);
  await assert.rejects(owner.reconcile(operation, { ...current, principalId: 'another-fictional-operator' }), { code: 'outbound-approval-mismatch' });
  assert.equal(projectCapacityWorkspace(metadata.listOpenLoops(), { now: acceptedAt }).board.waiting[0].loopId, sent.loopId);
  assert.equal(metadata.getQuietAttentionInbox({ now: acceptedAt }).attention.length, 0);
  assert.equal(metadata.getQuietAttentionInbox({ now: draft.reviewAt }).attention[0].reason, 'review-time');
  const choice = { externalId: 'fictional-incoming-quote', version: 'fixture-v2' };
  const inbox = createScopedMailboxIntake({ metadata, mailbox: {
    async readExact() { return { ...choice, system: draft.provider, accountBinding: draft.mailboxBinding, folder: 'inbox',
      occurredAt: '2026-10-22T00:00:00Z', observedAt: '2026-10-22T00:00:00Z', summary: 'Review the fictional response.',
      accepted: { topicId, kind: 'quote', caseId: sent.receipt.caseId, requiresDecision: true } }; }, isCurrent: () => true
  } });
  const reply = await inbox.intake({ topicId, message: choice, scope: { accountBinding: draft.mailboxBinding, folders: ['inbox'],
    sinceUtc: '2026-10-01T00:00:00Z', beforeUtc: '2026-11-01T00:00:00Z', maxMessages: 1, batchKind: 'canary' } });
  assert.equal(reply.loop.loopId, sent.loopId);
  assert.equal(reply.loop.state, 'decision-needed');
  assert.equal(metadata.listOpenLoops().length, 1);
}));

test('a lost support-provider response reconciles across reopen without duplicate dispatch or ticket', () => fixture(async ({ metadata, topic, provider, current, create, reopen, calls }) => {
  const ticket = approve({ ...draft, expectedTopicRevision: topic.revision, kind: 'support-request', recipient: 'fictional-support-queue' });
  const broken = create({ ...provider, async dispatch(intent, check) { provider.dispatch(intent, check); throw new Error('Fictional network timeout'); } });
  assert.equal((await broken.send(ticket, current)).status, 'unknown');
  assert.equal(metadata.listOpenLoops().length, 0);
  metadata = reopen();
  const recovered = create();
  assert.equal((await recovered.send(ticket, current)).status, 'unknown');
  const result = await recovered.reconcile(ticket, current);
  assert.equal(result.receipt.outcome, 'ticket-created');
  assert.equal(calls(), 1);
  assert.equal(metadata.listOpenLoops().length, 1);
  assert.deepEqual(await recovered.reconcile(ticket, current), result);
}));

test('revalidates the grant and attachment revision at the provider effect boundary', () => fixture(async ({ metadata, topic, provider, create, calls }) => {
  const note = { referenceId: 'fictional-brief', revision: 'fictional-v1', name: 'brief.md' };
  const reference = { version: 1, referenceId: note.referenceId, topicId, sourceSystem: 'obsidian', sourceKind: 'note', externalSourceId: 'fictional-brief-note', observedRevision: note.revision };
  metadata.createSourceReference(reference);
  const operation = approve({ ...draft, expectedTopicRevision: topic.revision, attachments: [note] });
  let active = true;
  const authority = { principalId, isCurrent: () => active };
  let sent = 0;
  const owner = create({ ...provider, async dispatch(intent, check) {
    await Promise.resolve();
    metadata.observeSourceReferences([{ ...reference, observedRevision: 'fictional-v2' }]);
    check(); sent += 1;
    return provider.dispatch(intent, check);
  } });
  assert.equal((await owner.send(operation, authority)).status, 'unknown');
  assert.equal(sent, 0);
  assert.equal(calls(), 0);
  await assert.rejects(owner.send({ ...operation, draft: { ...operation.draft, body: 'Changed scope' } }, authority), { code: 'outbound-approval-mismatch' });
  active = false;
  await assert.rejects(owner.reconcile(operation, authority), { code: 'outbound-authority-revoked' });
  assert.equal(metadata.listOpenLoops().length, 0);
}));

test('only a provider-sealed refusal can close an uncertain send as not applied', () => fixture(async ({ metadata, topic, current, create }) => {
  const operation = approve({ ...draft, expectedTopicRevision: topic.revision });
  let sealed = false;
  const adapter = { dispatch() { throw new Error('Fictional effect unavailable'); }, reconcile(intent) {
    return { operationId: intent.operationId, provider: intent.draft.provider, intentDigest: intent.intentDigest, outcome: 'not-applied', dispatchKeyClosed: sealed };
  } };
  const owner = create(adapter);
  assert.equal((await owner.send(operation, current)).status, 'unknown');
  assert.equal((await owner.reconcile(operation, current)).status, 'unknown');
  sealed = true;
  assert.equal((await owner.reconcile(operation, current)).status, 'not-applied');
  assert.equal((await owner.send(operation, current)).status, 'not-applied');
  assert.equal(metadata.listOpenLoops().length, 0);
}));

test('a revoked operator cannot dispatch after a provider preparation wait', () => fixture(async ({ metadata, topic, provider, create, calls }) => {
  const operation = approve({ ...draft, expectedTopicRevision: topic.revision });
  let enabled = true;
  const owner = create({ ...provider, async dispatch(intent, check) {
    await Promise.resolve();
    enabled = false;
    check();
    return provider.dispatch(intent, check);
  } });
  assert.equal((await owner.send(operation, { principalId, isCurrent: () => enabled })).status, 'unknown');
  assert.equal(calls(), 0);
  assert.equal(metadata.listOpenLoops().length, 0);
}));

test('reconciles an externally committed send after the dispatch process dies before local publication', { timeout: 30000 }, () => fixture(async ({ root, metadata, topic, current, create }) => {
  const operation = approve({ ...draft, expectedTopicRevision: topic.revision });
  const ownerModule = new URL('../src/open-loops/supplier-outbound.mjs', import.meta.url).href;
  const storageModule = new URL('../src/metadata/service.mjs', import.meta.url).href;
  const program = `
    import path from 'node:path';
    import {DatabaseSync} from 'node:sqlite';
    import {createSupplierOutbound} from ${JSON.stringify(ownerModule)};
    import {openCommandCenterMetadataService} from ${JSON.stringify(storageModule)};
    const root = process.argv[1];
    const metadata = openCommandCenterMetadataService({stateDir: root});
    const providerDb = new DatabaseSync(path.join(root, 'fictional-provider.sqlite'));
    const acceptedAt = ${JSON.stringify(acceptedAt)};
    const workflow = createSupplierOutbound({metadata, clock: () => acceptedAt, provider: {
      dispatch(intent, current) {
        current();
        const receipt = {operationId: intent.operationId, intentDigest: intent.intentDigest, provider: intent.draft.provider,
          outcome: 'sent', id: 'fictional-crash-receipt', version: 'fixture-v1', caseId: 'fictional-case-crash', acceptedAt};
        providerDb.prepare('INSERT INTO dispatches VALUES (?, ?)').run(intent.operationId, JSON.stringify(receipt));
        process.send('provider-committed');
        return new Promise(() => {});
      }, reconcile() { throw new Error('Not used by dispatch worker'); }
    }});
    setInterval(() => {}, 1000);
    await workflow.send(${JSON.stringify(operation)}, { principalId: ${JSON.stringify(principalId)}, isCurrent: () => true });
  `;
  const child = spawn(process.execPath, ['--input-type=module', '--eval', program, root], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  const exited = once(child, 'exit');
  try {
    await Promise.race([once(child, 'message'), exited.then(result => { throw new Error(`Outbound worker exited before dispatch: ${result}`); })]);
    assert.equal(metadata.listOpenLoops().length, 0);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
  }
  const recovered = await create().reconcile(operation, current);
  assert.equal(recovered.receipt.id, 'fictional-crash-receipt');
  assert.equal(recovered.status, 'applied');
  assert.equal(metadata.listOpenLoops().length, 1);
}));

const quote = { id: 'fictional-quote-17', revision: 'rev-3', scope: 'Install the fictional replacement pump.', terms: 'Price includes parts, labour and tax.',
  cents: 80_000, currency: 'AUD', expiresAt: '2026-10-21T00:00:00.000Z', paymentOn: '2026-11-11' };

test('quote acceptance rejects revised terms, reconciles one exact receipt and records one planned payment', () => fixture(async ({ metadata, topic, current, create }) => {
  const operation = approve({ ...draft, kind: 'quote-acceptance', expectedTopicRevision: topic.revision, quote });
  let revision = 'rev-4';
  let sends = 0;
  let receipt;
  const owner = create({ async readQuote() { return { ...quote, revision, recipient: draft.recipient }; },
    async dispatch(intent, check) {
      check();
      sends += 1;
      receipt = { operationId: intent.operationId, intentDigest: intent.intentDigest, provider: intent.draft.provider, outcome: 'quote-accepted',
        id: 'fixture-quote-receipt', version: 'fixture-v2', caseId: 'fixture-acceptance-case', acceptedAt, quoteId: quote.id, quoteRevision: quote.revision,
        cents: quote.cents, currency: quote.currency };
      throw new Error('Fictional acknowledgement lost');
    }, reconcile: async () => receipt });
  await assert.rejects(owner.send(operation, current), { code: 'outbound-quote-revised' });
  assert.equal(sends, 0);
  revision = quote.revision;
  assert.equal((await owner.send(operation, current)).status, 'unknown');
  assert.equal(sends, 1);
  assert.deepEqual(metadata.listConfirmedSupplierPurchases(topicId, () => {}), []);
  await assert.rejects(owner.send(approve(operation.draft, 'fictional-competing-quote'), current), { code: 'outbound-recovery-required' });
  const write = await owner.reconcile(operation, current);
  assert.equal(write.status, 'applied');
  assert.equal(write.purchase.paymentOn, quote.paymentOn);
  assert.equal(write.purchase.cents, quote.cents);
  assert.equal(write.receipt.quoteRevision, quote.revision);
  assert.deepEqual(await owner.reconcile(operation, current), write);
  assert.deepEqual(metadata.listConfirmedSupplierPurchases(topicId, () => {}), [write.purchase]);
  await assert.rejects(owner.send(approve({ ...operation.draft, subject: 'Another attempt at the same approved quote' }, 'fictional-another-quote-attempt'), current), { code: 'outbound-quote-claimed' });
  assert.equal(sends, 1);
}));

for (const competing of [false, true]) test(`accepted quote ${competing ? 'preserves a competing decision' : 'resolves the exact linked decision'}`, () => fixture(async ({ metadata, topic, current, create }) => {
  const incoming = metadata.ingestIncomingMessage({ schemaVersion: 1, logicalOperationId: 'fictional-quote-decision', message: {
    schemaVersion: 1, channel: 'email', topicId, source: { system: 'fictional', externalId: 'fictional-quote', version: 'v1' },
    occurredAt: acceptedAt, observedAt: acceptedAt, historicalBaseline: false, disposition: 'explicit-request', requestKind: 'review', explicitRequest: true,
    summary: 'Review the fictional quote.'
  } }).loop;
  const approved = approve({ ...draft, kind: 'quote-acceptance', expectedTopicRevision: topic.revision,
    quote: { ...quote, decisionId: incoming.loopId, decisionRevision: incoming.revision } });
  const owner = create({ readQuote: async () => ({ ...quote, recipient: draft.recipient }),
    async dispatch(intent, check) {
      check();
      if (competing) metadata.reconcileOpenLoop({ schemaVersion: 1, logicalOperationId: 'fictional-independent-decision', expectedRevision: incoming.revision,
        loop: { ...incoming, title: 'Different decision recorded by the operator', revision: incoming.revision + 1, state: 'resolved' }, updatedAt: acceptedAt });
      return { operationId: intent.operationId, intentDigest: intent.intentDigest, provider: intent.draft.provider, outcome: 'quote-accepted',
        id: 'fixture-quote-receipt', version: 'fixture-v2', caseId: 'fixture-case', acceptedAt, quoteId: quote.id, quoteRevision: quote.revision,
        cents: quote.cents, currency: quote.currency };
    }, reconcile: async () => null });
  const result = await owner.send(approved, current);
  const decision = metadata.getOpenLoop(incoming.loopId);
  assert.equal(result.status, 'applied');
  assert.equal(decision.state, 'resolved');
  assert.equal(decision.revision, incoming.revision + 1);
  assert.equal(result.decisionStatus, competing ? 'changed' : 'recorded');
  assert.equal(decision.title, competing ? 'Different decision recorded by the operator' : incoming.title);
  assert.equal(metadata.listConfirmedSupplierPurchases(topicId, () => {}).length, 1);
}));

const appointment = { requestId: 'fixture-appointment-request', type: 'Fictional maintenance visit',
  slotFrom: '2026-10-26T00:00:00.000Z', slotTo: '2026-10-26T08:00:00.000Z', maxFeeCents: 2500, disclosures: ['Fictional customer name'] };
const booking = { id: 'fictional-booking-41', type: appointment.type, startsAt: '2026-10-26T04:00:00.000Z', endsAt: '2026-10-26T05:00:00.000Z',
  feeCents: 2000, currency: 'AUD', disclosures: ['Fictional customer name'] };

test('an allowed simulated call recovers the original booking and creates one Planner appointment', () => fixture(async ({ metadata, topic, provider, current, create, reopen }) => {
  const operation = approve({ ...draft, kind: 'appointment-call', expectedTopicRevision: topic.revision, appointment });
  let calls = 0;
  let receipt;
  const adapter = { ...provider, callAppointment(intent, controls) {
    controls.beforeCall();
    assert.equal(controls.introduction, appointmentIntroduction);
    calls += 1;
    controls.approveBooking(booking);
    receipt = { operationId: intent.operationId, intentDigest: intent.intentDigest, provider: intent.draft.provider, outcome: 'appointment-booked',
      id: 'fixture-call-receipt', version: 'fixture-v1', caseId: 'fixture-call-case', acceptedAt, booking };
    throw new Error('Fictional call interrupted after booking');
  }, reconcile: () => receipt };
  assert.equal((await create(adapter).send(operation, current)).status, 'unknown');
  assert.equal(metadata.listOpenLoops().length, 0);
  metadata = reopen();
  const owner = create(adapter);
  const result = await owner.reconcile(operation, current);
  assert.equal(result.receipt.booking.id, booking.id);
  assert.equal(result.receipt.booking.startsAt, booking.startsAt);
  assert.deepEqual(await owner.send(operation, current), result);
  assert.equal(calls, 1);
  const loops = metadata.listOpenLoops();
  assert.equal(loops.length, 1);
  assert.deepEqual(projectCapacityWorkspace(loops, { now: acceptedAt }).agenda.map(entry => [entry.kind, entry.at]), [['appointment', booking.startsAt]]);
  assert.deepEqual(projectCapacityWorkspace(loops, { now: '2026-10-27T00:00:00Z' }).agenda, []);
  assert.equal(metadata.getOpenLoopObservation(loops[0].evidenceObservationIds[0]).facts.appointmentConfirmationId, booking.id);
}));

test('voicemail and choices beyond the call grant return for review without a booking', () => fixture(async ({ metadata, topic, provider, current, create }) => {
  const choices = [
    { reason: 'voicemail' },
    { reason: 'different-slot', proposal: { ...booking, startsAt: '2026-10-27T04:00:00Z', endsAt: '2026-10-27T05:00:00Z' } },
    { reason: 'higher-fee', proposal: { ...booking, feeCents: 3000 } },
    { reason: 'additional-disclosure', proposal: { ...booking, disclosures: ['Unapproved fictional information'] } },
    { reason: 'different-type', proposal: { ...booking, type: 'Fictional upgrade' } }
  ];
  for (const [index, choice] of choices.entries()) {
    const operation = approve({ ...draft, kind: 'appointment-call', expectedTopicRevision: topic.revision,
      appointment: { ...appointment, requestId: `fictional-request-${index}` } }, `fictional-call-${index}`);
    const owner = create({ ...provider, callAppointment(intent, controls) {
      controls.beforeCall();
      if (choice.proposal) assert.throws(() => controls.approveBooking(choice.proposal), { code: 'outbound-appointment-outside-grant' });
      return { operationId: intent.operationId, intentDigest: intent.intentDigest, provider: intent.draft.provider, outcome: 'needs-review',
        dispatchKeyClosed: true, reason: choice.reason, ...(choice.reason === 'higher-fee' ? { feeCents: choice.proposal.feeCents } : {}) };
    } });
    const result = await owner.send(operation, current);
    assert.equal(result.status, 'not-applied');
    assert.equal(result.review.reason, choice.reason);
    assert.deepEqual(await owner.reconcile(operation, current), result);
  }
  assert.deepEqual(metadata.listOpenLoops(), []);
}));
