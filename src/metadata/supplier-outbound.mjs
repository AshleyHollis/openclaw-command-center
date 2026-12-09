import { createHash } from 'node:crypto';
import { normalizeLoop, normalizeObservation } from '../open-loops/contracts.mjs';
import { supplierCaseLoopId, supplierCaseSubject, supplierMailboxNamespace } from '../open-loops/message-intake.mjs';
import { supplierOutboundKind } from '../open-loops/supplier-outbound.mjs';
import { confirmedAppointmentSubject, newConfirmedAppointment } from '../open-loops/confirmed-appointment.mjs';

export function installSupplierOutbound(service, { mutate, inspect, fail, storeObservation, storeLoop, mapLoop }) {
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

  service.listConfirmedSupplierPurchases = (topicId, assertCurrent) => inspect(db => {
    assertCurrent();
    return db.prepare(`SELECT json_extract(result_identity, '$.result.purchase') AS purchase FROM operation_journal
      WHERE operation_kind = ? AND state = 'applied' AND result_status = 'quote-accepted'
      AND json_extract(result_identity, '$.intent.draft.topicId') = ? ORDER BY created_at, logical_operation_id`)
      .all(supplierOutboundKind, topicId).map(row => JSON.parse(row.purchase));
  });

  service.findOutlookSupplierReply = ({ topicId, principalId, mailboxGrant, inReplyTo, sender }, assertCurrent) => inspect(db => {
    assertCurrent();
    const rows = db.prepare(`SELECT json_extract(result_identity, '$.result.receipt.caseId') AS caseId,
      json_extract(result_identity, '$.intent.draft.subject') AS subject FROM operation_journal
      WHERE operation_kind = ? AND state = 'applied' AND result_status = 'sent'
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
