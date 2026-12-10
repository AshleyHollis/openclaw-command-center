import { createHash } from 'node:crypto';
import { normalizeLoop, normalizeObservation } from '../open-loops/contracts.mjs';
import { supplierCaseLoopId, supplierCaseSubject, supplierMailboxNamespace } from '../open-loops/message-intake.mjs';
import { supplierOutboundKind } from '../open-loops/supplier-outbound.mjs';
import { confirmedAppointmentSubject, newConfirmedAppointment } from '../open-loops/confirmed-appointment.mjs';
import { confirmedAppointmentEvent } from '../open-loops/appointment-call.mjs';

export function installSupplierOutbound(service, { mutate, inspect, fail, storeObservation, storeLoop, mapLoop, storeOutlookReader }) {
  function existing(db, intent) {
    const row = db.prepare('SELECT * FROM operation_journal WHERE logical_operation_id = ?').get(intent.operationId);
    if (row && (row.operation_kind !== supplierOutboundKind || row.intent_digest !== intent.intentDigest)) {
      fail('outbound-intent-mismatch', 'The operation belongs to a different outbound approval.');
    }
    return row;
  }

  function assertTopic(db, draft, expected) {
    const topic = db.prepare('SELECT lifecycle, para_category, revision FROM topics WHERE topic_id = ?').get(draft.topicId);
    if (!topic || topic.lifecycle !== 'active' || topic.para_category === 'archive' || expected && topic.revision !== draft.expectedTopicRevision) {
      fail('outbound-topic-stale', 'The original active Topic changed. Review the request again.');
    }
  }

  function assertDispatchBasis(db, draft, clockTime) {
    if (clockTime < draft.sendAfter || clockTime >= draft.sendBefore) fail('outbound-outside-window', 'The approved send window is closed or has not opened.');
    assertTopic(db, draft, true);
    if (draft.quote?.decisionId && !currentDecision(db, draft)) fail('outbound-decision-stale', 'The linked decision changed before acceptance.');
    for (const attachment of draft.attachments) {
      const ref = db.prepare('SELECT topic_id, source_kind, last_observed_revision FROM source_references WHERE reference_id = ?').get(attachment.referenceId);
      if (!ref || ref.topic_id !== draft.topicId || !['document', 'note'].includes(ref.source_kind) || ref.last_observed_revision !== attachment.revision) {
        fail('outbound-attachment-stale', 'The exact approved attachment changed or is unavailable.');
      }
    }
  }

  function currentDecision(db, draft) {
    const decision = mapLoop(db, db.prepare('SELECT * FROM open_loops WHERE loop_id = ?').get(draft.quote.decisionId));
    return decision?.topicId === draft.topicId && decision.revision === draft.quote.decisionRevision &&
      ['response', 'decision'].includes(decision.kind) && ['confirmed', 'decision-needed'].includes(decision.state) &&
      !decision.attention?.pendingClarificationId ? decision : undefined;
  }

  function view(intent, row) {
    if (!row) fail('outbound-missing', 'The reviewed request has no dispatch record.');
    const proof = JSON.parse(row.result_identity);
    return Object.freeze({ operationId: intent.operationId, status: row.state, ...(proof.result ? proof.result : {}) });
  }

  service.claimSupplierOutbound = (intent, clockTime, assertCurrent) => mutate(null, db => {
    assertCurrent();
    const prior = existing(db, intent);
    if (prior) return { dispatch: false, result: view(intent, prior) };
    assertDispatchBasis(db, intent.draft, clockTime);
    if (db.prepare(`SELECT 1 FROM operation_journal WHERE operation_kind = ? AND state = 'unknown'
      AND json_extract(result_identity, '$.intent.principalId') = ? AND json_extract(result_identity, '$.intent.draft') = json(?)`)
      .get(supplierOutboundKind, intent.principalId, JSON.stringify(intent.draft))) {
      fail('outbound-recovery-required', 'An identical request has an uncertain outcome. Recover it before sending again.');
    }
    if (intent.draft.provider === 'microsoft-graph' && db.prepare(`SELECT 1 FROM operation_journal
      WHERE operation_kind = ? AND state = 'unknown'
      AND json_extract(result_identity, '$.intent.draft.provider') = 'microsoft-graph'
      AND json_extract(result_identity, '$.intent.draft.mailboxGrant') = ?
      AND lower(json_extract(result_identity, '$.intent.draft.recipient')) = lower(?)
      AND json_extract(result_identity, '$.intent.draft.subject') = ?
      AND json_extract(result_identity, '$.intent.draft.body') = ?`)
      .get(supplierOutboundKind, intent.draft.mailboxGrant, intent.draft.recipient, intent.draft.subject, intent.draft.body)) {
      fail('outbound-recovery-required', 'This email has an uncertain send. Recover it before sending again.');
    }
    if (intent.draft.quote && db.prepare(`SELECT 1 FROM operation_journal WHERE operation_kind = ? AND state IN ('unknown', 'applied')
      AND json_extract(result_identity, '$.intent.draft.provider') = ? AND json_extract(result_identity, '$.intent.draft.mailboxBinding') = ?
      AND json_extract(result_identity, '$.intent.draft.quote.id') = ?`)
      .get(supplierOutboundKind, intent.draft.provider, intent.draft.mailboxBinding, intent.draft.quote.id)) {
      fail('outbound-quote-claimed', 'This quote already has a confirmed or uncertain acceptance.');
    }
    if (intent.draft.quoteEmail && db.prepare(`SELECT 1 FROM operation_journal WHERE operation_kind = ? AND state IN ('unknown', 'applied')
      AND json_extract(result_identity, '$.intent.draft.mailboxGrant') = ?
      AND json_extract(result_identity, '$.intent.draft.quoteEmail.externalId') = ?`)
      .get(supplierOutboundKind, intent.draft.mailboxGrant, intent.draft.quoteEmail.externalId)) {
      fail('outbound-quote-claimed', 'An acceptance email already has a sent or uncertain result for this Outlook quote.');
    }
    if (intent.draft.appointment && db.prepare(`SELECT 1 FROM operation_journal WHERE operation_kind = ? AND state IN ('unknown', 'applied')
      AND json_extract(result_identity, '$.intent.draft.provider') = ? AND json_extract(result_identity, '$.intent.draft.mailboxBinding') = ?
      AND json_extract(result_identity, '$.intent.draft.appointment.requestId') = ?`)
      .get(supplierOutboundKind, intent.draft.provider, intent.draft.mailboxBinding, intent.draft.appointment.requestId)) {
      fail('outbound-appointment-claimed', 'This appointment request already has a confirmed or uncertain outcome.');
    }
    db.prepare(`INSERT INTO operation_journal (logical_operation_id, transport_request_id, intent_digest, operation_kind, state, result_status, result_identity, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'unknown', 'dispatch-claimed', ?, ?, ?)`)
      .run(intent.operationId, intent.operationId, intent.intentDigest, supplierOutboundKind, JSON.stringify({ intent }), clockTime, clockTime);
    assertCurrent();
    return { dispatch: true };
  });

  service.assertSupplierOutbound = (intent, clockTime, assertCurrent) => inspect(db => {
    assertCurrent();
    if (existing(db, intent)?.state !== 'unknown') fail('outbound-not-dispatchable', 'The outbound request is no longer available for dispatch.');
    assertDispatchBasis(db, intent.draft, clockTime);
  });

  service.readSupplierOutbound = (intent, assertCurrent, { allowMissing = false } = {}) => inspect(db => {
    assertCurrent();
    const row = existing(db, intent);
    return !row && allowMissing ? null : view(intent, row);
  });

  service.inspectSupplierOutbound = ({ topicId, principalId }, assertCurrent) => inspect(db => {
    assertCurrent();
    const row = db.prepare(`SELECT result_identity FROM operation_journal WHERE operation_kind = ? AND state = 'unknown'
      AND json_extract(result_identity, '$.intent.principalId') = ? AND json_extract(result_identity, '$.intent.draft.topicId') = ?
      ORDER BY created_at, logical_operation_id LIMIT 1`).get(supplierOutboundKind, principalId, topicId);
    return row ? JSON.parse(row.result_identity).intent : null;
  });

  service.listConfirmedSupplierPurchases = (topicId, assertCurrent, sourcePrincipal = null) => inspect(db => {
    assertCurrent();
    const eligible = sourcePrincipal === null
      ? "coalesce(json_extract(result_identity, '$.confirmation.financeTopicId'), json_extract(result_identity, '$.intent.draft.topicId')) = ?"
      : "json_extract(result_identity, '$.intent.draft.topicId') = ? AND json_extract(result_identity, '$.intent.principalId') = ?";
    return db.prepare(`SELECT json_extract(result_identity, '$.result.purchase') AS purchase, result_status,
      json_extract(result_identity, '$.result.loopId') AS sourceLoopId,
      json_extract(result_identity, '$.intent.draft.topicId') AS sourceTopicId,
      coalesce(json_extract(result_identity, '$.confirmation.financeTopicId'), json_extract(result_identity, '$.intent.draft.topicId')) AS financeTopicId,
      CASE WHEN ? = 0 THEN NULL WHEN result_status = 'quote-confirmed' THEN (
        SELECT occurred_at FROM source_observations WHERE observation_id = json_extract(result_identity, '$.result.purchase.receiptId')
      ) ELSE json_extract(result_identity, '$.result.receipt.acceptedAt') END AS confirmedAt
      FROM operation_journal
      WHERE operation_kind = ? AND state = 'applied' AND result_status IN ('quote-accepted', 'quote-confirmed')
      AND ${eligible} ORDER BY created_at, logical_operation_id`)
      .all(sourcePrincipal === null ? 0 : 1, supplierOutboundKind, topicId,
        ...(sourcePrincipal === null ? [] : [sourcePrincipal])).map(row => ({
        ...JSON.parse(row.purchase),
        ...(row.result_status === 'quote-confirmed' && row.sourceLoopId ? { sourceLoopId: row.sourceLoopId, sourceTopicId: row.sourceTopicId } : {}),
        ...(sourcePrincipal !== null && row.confirmedAt ? { financeTopicId: row.financeTopicId, confirmedAt: row.confirmedAt } : {})
      }));
  });

  service.findOutlookSupplierReply = ({ topicId, principalId, mailboxGrant, inReplyTo, sender }, assertCurrent) => inspect(db => {
    assertCurrent();
    const rows = db.prepare(`SELECT logical_operation_id AS operationId, json_extract(result_identity, '$.result.receipt.caseId') AS caseId,
      json_extract(result_identity, '$.intent.draft.subject') AS subject,
      json_extract(result_identity, '$.intent.draft.quoteEmail.reference') AS quoteReference,
      json_extract(result_identity, '$.intent.draft.quoteEmail.cents') AS quoteCents FROM operation_journal
      WHERE operation_kind = ? AND state = 'applied' AND result_status IN ('sent', 'quote-confirmed')
      AND json_extract(result_identity, '$.intent.draft.provider') = 'microsoft-graph'
      AND json_extract(result_identity, '$.intent.draft.mailboxGrant') = ?
      AND json_extract(result_identity, '$.intent.principalId') = ?
      AND json_extract(result_identity, '$.intent.draft.topicId') = ?
      AND lower(json_extract(result_identity, '$.intent.draft.recipient')) = lower(?)
      AND json_extract(result_identity, '$.result.receipt.internetMessageId') = ? LIMIT 2`)
      .all(supplierOutboundKind, mailboxGrant, principalId, topicId, sender, inReplyTo);
    assertCurrent();
    return rows.length === 1 ? rows[0] : undefined;
  });

  function replayConfirmation(db, { topicId, principalId, mailboxGrant, externalId, confirmationIntent }) {
    const rows = db.prepare(`SELECT json_extract(result_identity, '$.confirmation') AS confirmation FROM operation_journal
      WHERE operation_kind = ? AND state = 'applied' AND result_status = 'quote-confirmed'
      AND json_extract(result_identity, '$.intent.draft.topicId') = ?
      AND json_extract(result_identity, '$.intent.principalId') = ?
      AND json_extract(result_identity, '$.intent.draft.mailboxGrant') = ?
      AND json_extract(result_identity, '$.confirmation.identity[0]') = ? LIMIT 2`)
      .all(supplierOutboundKind, topicId, principalId, mailboxGrant, externalId);
    if (!rows.length) return null;
    const confirmation = JSON.parse(rows[0].confirmation);
    if (rows.length === 1 && !confirmation.confirmationIntent) return null;
    if (rows.length !== 1 || confirmation.confirmationIntent !== confirmationIntent) {
      fail('conflict', 'This Outlook reply has a different recorded quote confirmation.');
    }
    return { ...confirmation.publication, disposition: 'duplicate' };
  }

  service.replayOutlookSupplierConfirmation = (input, assertCurrent) => inspect(db => {
    assertCurrent();
    const result = replayConfirmation(db, input);
    assertCurrent();
    return result;
  });

  service.confirmOutlookSupplierQuote = ({ topicId, topicRevision, principalId, mailboxGrant, mailboxId, operationId, record,
    amount, paymentOn, financeTarget, confirmationIntent }, assertCurrent) => mutate(null, db => {
    assertCurrent();
    const replay = replayConfirmation(db, { topicId, principalId, mailboxGrant, externalId: record.externalId, confirmationIntent });
    if (replay) return replay;
    const row = db.prepare(`SELECT result_identity FROM operation_journal WHERE logical_operation_id = ?
      AND operation_kind = ? AND state = 'applied' AND result_status IN ('sent', 'quote-confirmed')`).get(operationId, supplierOutboundKind);
    const prior = row && JSON.parse(row.result_identity);
    const draft = prior?.intent.draft;
    const quote = draft?.quoteEmail;
    if (!quote || quote.cents !== amount || draft.provider !== 'microsoft-graph' || draft.mailboxGrant !== mailboxGrant ||
        draft.topicId !== topicId || prior.intent.principalId !== principalId || draft.recipient.toLowerCase() !== record.sender.toLowerCase() ||
        prior.result.receipt.internetMessageId !== record.inReplyTo || record.occurredAt < prior.result.receipt.acceptedAt) {
      fail('not-applied', 'The reply does not match the exact sent acceptance and approved quote amount.');
    }
    assertTopic(db, { ...draft, expectedTopicRevision: topicRevision }, true);
    const financeTopicId = financeTarget?.topicId ?? topicId;
    const identity = [record.externalId, record.version, paymentOn];
    if (prior.confirmation) {
      if (JSON.stringify(prior.confirmation.identity) !== JSON.stringify(identity) ||
          (prior.confirmation.financeTopicId ?? topicId) !== financeTopicId ||
          (prior.confirmation.financeRevision ?? null) !== (financeTarget?.revision ?? null)) {
        fail('conflict', 'This accepted quote already has a different confirmation, planned date or Finances Topic.');
      }
      return { ...prior.confirmation.publication, disposition: 'duplicate' };
    }
    if (financeTarget) {
      const target = db.prepare("SELECT revision FROM topics WHERE topic_id = ? AND lifecycle = 'active' AND para_category <> 'archive'").get(financeTopicId);
      if (!target || target.revision !== financeTarget.revision) fail('conflict', 'The selected Finances Topic changed. Review the confirmation again.');
    }
    const loop = mapLoop(db, db.prepare('SELECT * FROM open_loops WHERE loop_id = ?').get(prior.result.loopId));
    if (!loop || loop.topicId !== topicId || !['waiting', 'resolved'].includes(loop.state) || loop.attention?.pendingClarificationId) {
      fail('conflict', 'The linked Waiting item changed. Open it before recording the supplier confirmation.');
    }
    const updatedAt = new Date().toISOString();
    const { receipt } = prior.result;
    const observationId = `supplier-confirmation:${createHash('sha256').update(operationId).digest('hex')}`;
    const observation = normalizeObservation({ schemaVersion: 1, observationId, type: 'quote', topicId,
      source: { system: `outlook-quote:${mailboxGrant}`, kind: 'email', externalId: record.externalId, version: record.version },
      occurredAt: record.occurredAt, observedAt: record.observedAt, historicalBaseline: false,
      entityRefs: [{ kind: 'supplier-case', id: receipt.caseId }],
      facts: { summary: record.summary, mailboxSystem: 'microsoft-graph', supplierCaseId: receipt.caseId, quoteId: quote.reference,
        amount, currency: 'AUD', plannedPaymentOn: paymentOn, status: 'quote-confirmed' } });
    storeObservation(db, observation);
    storeOutlookReader(db, observation, operationId, { mailboxId, folderId: record.folder, webLink: record.webLink });
    const resolved = normalizeLoop({ ...loop, state: 'resolved', attention: { ...loop.attention, actions: [], activated: false },
      evidenceObservationIds: [...loop.evidenceObservationIds, observationId], revision: loop.revision + 1 });
    storeLoop(db, resolved, loop.revision, { [observationId]: 'resolution' }, updatedAt);
    const purchase = { id: operationId, title: draft.subject, cents: amount, currency: 'AUD', paymentOn,
      quoteId: quote.reference, quoteRevision: quote.version, receiptId: observationId };
    const publication = { disposition: 'inserted', association: 'matched', observationId, loopId: loop.loopId,
      state: resolved.state, confirmedQuote: { cents: amount, paymentOn, ...(financeTarget ? { financeTopicId } : {}) } };
    db.prepare("UPDATE operation_journal SET result_status = 'quote-confirmed', result_identity = ?, updated_at = ? WHERE logical_operation_id = ?")
      .run(JSON.stringify({ ...prior, result: { ...prior.result, purchase }, confirmation: { identity, publication, confirmationIntent,
        ...(financeTarget ? { financeTopicId, financeRevision: financeTarget.revision } : {}) } }), updatedAt, operationId);
    assertCurrent();
    return publication;
  });

  function publishQuote(db, intent, receipt, observation, updatedAt) {
    const { draft } = intent;
    const { quote } = draft;
    const decision = quote.decisionId ? currentDecision(db, draft) : undefined;
    if (decision) {
      const loop = normalizeLoop({ ...decision, state: 'resolved', attention: { ...decision.attention, actions: [], activated: false },
        evidenceObservationIds: [...decision.evidenceObservationIds, observation.observationId], revision: decision.revision + 1 });
      storeLoop(db, loop, decision.revision, { [observation.observationId]: 'resolution' }, updatedAt);
    }
    return { receipt, ...(decision ? { loopId: decision.loopId } : {}),
      decisionStatus: decision ? 'recorded' : quote.decisionId ? 'changed' : 'not-linked',
      purchase: { id: intent.operationId, title: draft.subject, cents: quote.cents, currency: quote.currency,
        paymentOn: quote.paymentOn, quoteId: quote.id, quoteRevision: quote.revision, receiptId: receipt.id } };
  }

  service.finishSupplierOutbound = (intent, receipt, assertCurrent) => mutate(null, db => {
    assertCurrent();
    const row = existing(db, intent);
    const prior = view(intent, row);
    if (prior.status !== 'unknown') return prior;
    const updatedAt = new Date().toISOString();
    if (receipt.outcome === 'not-applied') {
      const result = receipt.review ? { review: receipt.review } : {};
      db.prepare("UPDATE operation_journal SET state = 'not-applied', result_status = 'not-applied', result_identity = ?, updated_at = ? WHERE logical_operation_id = ?")
        .run(JSON.stringify({ intent, result }), updatedAt, intent.operationId);
      assertCurrent();
      return { status: 'not-applied', operationId: intent.operationId, ...result };
    }
    const draft = intent.draft;
    assertTopic(db, draft, false);
    const system = supplierMailboxNamespace(draft.provider, draft.mailboxBinding);
    const subject = supplierCaseSubject(draft.topicId, system, draft.mailboxBinding, receipt.caseId);
    const observationId = `supplier-send:${createHash('sha256').update(intent.operationId).digest('hex')}`;
    const observation = normalizeObservation({ schemaVersion: 1, observationId,
      source: { system, kind: 'supplier-dispatch', externalId: receipt.id, version: receipt.version }, type: draft.quote ? 'quote' : receipt.booking ? 'appointment' : 'general', occurredAt: receipt.acceptedAt,
      observedAt: receipt.acceptedAt, historicalBaseline: false, topicId: draft.topicId,
      entityRefs: [{ kind: 'supplier-case', id: receipt.caseId }, ...(receipt.booking ? [{ kind: 'appointment', id: receipt.booking.id }] : [])],
      facts: { summary: draft.subject, status: receipt.outcome, supplierCaseId: receipt.caseId,
        ...(receipt.booking ? { appointment: receipt.booking, appointmentConfirmationId: receipt.booking.id, appointmentEndsAt: receipt.booking.endsAt,
          amount: receipt.booking.feeCents, currency: receipt.booking.currency, dueAt: receipt.booking.startsAt } : {}),
        ...(draft.quote ? { quoteId: draft.quote.id, quoteRevision: draft.quote.revision, amount: draft.quote.cents, currency: draft.quote.currency, plannedPaymentOn: draft.quote.paymentOn } : {}) } });
    storeObservation(db, observation);
    const result = draft.quote ? publishQuote(db, intent, receipt, observation, updatedAt)
      : receipt.booking ? publishAppointment(db, intent, receipt, observation, system, updatedAt)
        : publishRequest(db, intent, receipt, observation, subject, updatedAt);
    db.prepare("UPDATE operation_journal SET state = 'applied', result_status = ?, result_identity = ?, observed_revision = ?, updated_at = ? WHERE logical_operation_id = ?")
      .run(receipt.outcome, JSON.stringify({ intent, result }), receipt.version, updatedAt, intent.operationId);
    assertCurrent();
    return Object.freeze({ status: 'applied', operationId: intent.operationId, ...result });
  });

  service.listCallAppointmentTargets = ({ topicId, principalId, loopId = null }, assertCurrent) => inspect(db => {
    assertCurrent();
    const rows = db.prepare(`SELECT appointment.loop_id AS loopId, appointment.title, appointment.due_at AS startsAt,
      appointment.revision, json_extract(journal.result_identity, '$.result.receipt.booking.id') AS confirmationId,
      json_extract(journal.result_identity, '$.intent.draft.provider') AS provider,
      json_extract(journal.result_identity, '$.intent.draft.recipient') AS recipient
      FROM operation_journal journal
      JOIN open_loops appointment ON appointment.loop_id = json_extract(journal.result_identity, '$.result.loopId')
      WHERE journal.operation_kind = ? AND journal.state = 'applied' AND journal.result_status = 'appointment-booked'
      AND appointment.topic_id = ? AND appointment.state = 'confirmed' AND appointment.expected_event = ?
      AND json_extract(journal.result_identity, '$.intent.draft.topicId') = ?
      AND json_extract(journal.result_identity, '$.intent.principalId') = ?
      AND (? IS NULL OR appointment.loop_id = ?)
      ORDER BY appointment.due_at DESC, journal.updated_at DESC, journal.logical_operation_id`)
      .all(supplierOutboundKind, topicId, confirmedAppointmentEvent, topicId, principalId, loopId, loopId);
    const appointments = new Map();
    for (const row of rows) if (!appointments.has(row.loopId) && row.confirmationId) appointments.set(row.loopId, row);
    assertCurrent();
    return [...appointments.values()];
  });

  function publishAppointment(db, { draft }, receipt, { observationId }, system, updatedAt) {
    const { booking } = receipt;
    const stableSubjectId = confirmedAppointmentSubject(system, booking.id);
    const existing = mapLoop(db, db.prepare("SELECT * FROM open_loops WHERE loop_kind = 'general' AND stable_subject_id = ?").get(stableSubjectId));
    if (existing && (existing.topicId !== draft.topicId || existing.dueAt !== booking.startsAt)) fail('outbound-booking-conflict', 'The same booking has conflicting Topic or time evidence.');
    const loop = existing
      ? normalizeLoop({ ...existing, evidenceObservationIds: [...existing.evidenceObservationIds, observationId], revision: existing.revision + 1 })
      : newConfirmedAppointment({ stableSubjectId, topicId: draft.topicId, title: draft.subject, startsAt: booking.startsAt, observationId });
    storeLoop(db, loop, existing?.revision ?? 0, { [observationId]: existing ? 'update' : 'origin' }, updatedAt);
    return { receipt, loopId: loop.loopId };
  }

  function publishRequest(db, { draft }, receipt, { observationId }, subject, updatedAt) {
    const existingCase = mapLoop(db, db.prepare("SELECT * FROM open_loops WHERE loop_kind = 'response' AND stable_subject_id = ?").get(subject));
    const loop = normalizeLoop(existingCase ? { ...existingCase, evidenceObservationIds: [...existingCase.evidenceObservationIds, observationId], revision: existingCase.revision + 1 }
      : { schemaVersion: 1, loopId: supplierCaseLoopId(subject), kind: 'response', stableSubjectId: subject, topicId: draft.topicId, title: draft.subject,
        state: 'waiting', expectedEvent: 'Supplier reply', ...(draft.reviewAt ? { reviewAt: draft.reviewAt } : {}),
        attention: { ...(draft.reviewAt ? { reason: 'review-time', whyNow: 'The supplier reply is still outstanding.' } : {}), actions: ['Open evidence', 'Check with supplier'], currentEvidence: true },
        evidenceObservationIds: [observationId], revision: 1 });
    storeLoop(db, loop, existingCase?.revision ?? 0, { [observationId]: existingCase ? 'update' : 'origin' }, updatedAt);
    return { receipt, loopId: loop.loopId };
  }
}
