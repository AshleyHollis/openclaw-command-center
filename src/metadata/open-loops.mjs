import { createHash } from 'node:crypto';
import { previewAttentionPlan } from '../attention/plan-preview-tool.mjs';
import { maxSteps } from '../attention/plan-draft-contract.mjs';
import { assertAcceptedChatEffect } from '../open-loops/accepted-chat-scope.mjs';
import { planOrganizationChange } from '../open-loops/capacity-workspace.mjs';
import { normalizeLoop, normalizeLoopInventoryFilters, normalizeObservation } from '../open-loops/contracts.mjs';
import { planCommitmentCapture } from '../open-loops/commitment-capture.mjs';
import { assertMissingEmailDestination, inspectEmailIntakeResumeSelection } from '../open-loops/intake-accounting.mjs';
import { openLoopReminderOperationId, openLoopReminderReferenceId, planOpenLoopReminder } from '../open-loops/reminder-coordinator.mjs';
import { selectSupportingNoteTarget } from '../open-loops/supporting-note-target.mjs';
import { supportingNoteOperationId } from '../open-loops/supporting-note-annotation.mjs';
import { projectQuietInbox } from '../open-loops/quiet-attention.mjs';
import { confirmedAppointmentEvent } from '../open-loops/appointment-call.mjs';
import { installSupplierOutbound } from './supplier-outbound.mjs';
import { installResearchEquipment } from './research-equipment.mjs';
import { hasBillActionBinding } from './bill-actions.mjs';
import { sharedMessageSource } from '../native-ui/shared-selection.mjs';
import { emailReaderLocatorOperationId, scopedMailboxReaderIdentity } from '../open-loops/email-reader-locator.mjs';
import { validatedOutlookWebLink } from '../native-ui/outlook-web-link.mjs';

const OBSERVE_OPERATION = 'open-loop.observe.v1';
const RECONCILE_OPERATION = 'open-loop.reconcile.v1';
// Atomic owner commands use the existing reconcile receipt family so schema 9
// remains byte-compatible; operationKind is part of the canonical root intent.
const CHANGE_OPERATION = RECONCILE_OPERATION;
const CONFIRM_PLAN_OPERATION = 'attention.plan.confirm.v1';
const STOP_PLAN_REMINDERS_OPERATION = 'attention.plan.reminders-stop.v1';
const RECORD_PLAN_OUTCOME_OPERATION = 'attention.plan.outcome.v1';
const ORGANIZE_BATCH_OPERATION = 'attention.organize.batch.v1';
const organizationFields = ['action', 'importance', 'plannedAt', 'reviewAt', 'effortMinutes', 'contexts', 'dependencies'];
// Generic Topic cards have no plan origin. A plan card belongs to one exact
// Conversation, including when more than one Conversation is linked to a Topic.
const conversationCardPredicate = `(
  SELECT CASE WHEN COUNT(*) = 0 THEN 1
    WHEN COUNT(*) = 1 AND MAX(json_extract(o.facts_json, '$.referenceId') = ?
      AND json_extract(o.facts_json, '$.sessionId') = ?) = 1 THEN 1 ELSE 0 END
  FROM open_loop_evidence e JOIN source_observations o USING (observation_id)
  WHERE e.loop_id = inventory.loop_id AND o.source_system = 'command-center' AND o.source_kind = 'attention-plan'
)`;
const reminderStopKey = loopId => `attention-plan-reminders-stop:${loopId}`;
const reminderRescheduleKey = operationId => `attention-plan-reminder-reschedule:${operationId}`;
const terminalCardStates = new Set(['resolved', 'cancelled']);
const evidenceRoles = new Set(['origin', 'update', 'resolution', 'conflict']);

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).sort(([left], [right]) => left.localeCompare(right)).map(([key, item]) => [key, canonical(item)]));
  return value;
}
const digest = value => createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
const attentionPlanTiming = planned => planned?.kind === 'timed' ? { plannedAt: planned.at }
  : planned?.kind === 'all-day' ? { plannedDate: planned.date, plannedTimeZone: planned.timeZone } : {};
const freeze = value => {
  if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); }
  return value;
};

export function installOpenLoopMetadata(service, { mutate, inspect, ErrorType, recordAssignedIntakeOutcome }) {
  const fail = (code, message = code) => { throw new ErrorType(code, message); };
  const text = (value, field, maximum = 300) => {
    if (typeof value !== 'string' || value.trim() === '' || value.length > maximum) fail('open-loop-intent-invalid', `${field} must be a non-blank string`);
    return value.trim();
  };
  const now = value => {
    const result = value ?? new Date().toISOString();
    if (typeof result !== 'string' || Number.isNaN(Date.parse(result))) fail('open-loop-intent-invalid', 'observedAt must be a valid instant');
    return result;
  };
  const closed = (value, keys) => {
    if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !keys.includes(key))) fail('open-loop-intent-invalid');
    return value;
  };
  function operation(db, id, kind, intentDigest) {
    const row = db.prepare('SELECT * FROM open_loop_operations WHERE logical_operation_id = ?').get(id);
    if (!row) return null;
    if (row.operation_kind !== kind || row.intent_digest !== intentDigest) fail('open-loop-intent-mismatch', 'The logical operation ID was already used for another intent.');
    try {
      // Prepared Note bytes are private effect intent, never part of a replayed
      // user-decision response or a public bridge result.
      const { supportingNoteIntent: _privateIntent, appointmentLinkReceipt: _appointmentLinkReceipt, ...result } = JSON.parse(row.result_json);
      return freeze(result);
    } catch { fail('open-loop-receipt-invalid'); }
  }
  function receipt(db, id, kind, intentDigest, result, createdAt) {
    db.prepare("INSERT INTO open_loop_operations (logical_operation_id, operation_kind, intent_digest, state, result_json, created_at) VALUES (?, ?, ?, 'applied', ?, ?)").run(id, kind, intentDigest, JSON.stringify(result), createdAt);
    return freeze(result);
  }
  function mapObservation(row) {
    if (!row) return null;
    return freeze({
      schemaVersion: 1,
      observationId: row.observation_id,
      source: { system: row.source_system, kind: row.source_kind, externalId: row.external_source_id, version: row.source_version },
      type: row.observation_type,
      occurredAt: row.occurred_at,
      observedAt: row.observed_at,
      historicalBaseline: row.historical_baseline === 1,
      ...(row.topic_id === null ? {} : { topicId: row.topic_id }),
      entityRefs: JSON.parse(row.entity_refs_json),
      facts: JSON.parse(row.facts_json),
      digest: row.observation_digest
    });
  }
  // Preserve the latest plan revision even when it clears the previous date.
  const dateTimingQuery = loopKey => `SELECT json_object('due_date', json_extract(o.facts_json, '$.dueDate'),
        'due_time_zone', json_extract(o.facts_json, '$.dueTimeZone')) AS timing
      FROM open_loop_evidence e JOIN source_observations o ON o.observation_id = e.observation_id
      WHERE e.loop_id = ${loopKey} AND (
        (json_type(o.facts_json, '$.dueDate') = 'text' AND json_type(o.facts_json, '$.dueTimeZone') = 'text')
        OR (o.source_system = 'command-center' AND o.source_kind = 'attention-plan-revision'))
      ORDER BY e.linked_at DESC, json_extract(o.facts_json, '$.planCardRevision') DESC, e.observation_id DESC LIMIT 1`;
  const inventoryFields = `inventory.*,
    (SELECT json_group_array(e.observation_id ORDER BY e.observation_id)
     FROM open_loop_evidence e WHERE e.loop_id = inventory.loop_id) AS evidence_ids,
    CASE WHEN inventory.due_at IS NULL THEN (${dateTimingQuery('inventory.loop_id')}) END AS timing`;
  function mapLoop(db, row) {
    if (!row) return null;
    const evidenceObservationIds = row.evidence_ids !== undefined ? JSON.parse(row.evidence_ids)
      : db.prepare('SELECT observation_id FROM open_loop_evidence WHERE loop_id = ? ORDER BY observation_id').all(row.loop_id).map(item => item.observation_id);
    const attention = JSON.parse(row.attention_json);
    const timing = row.timing !== undefined ? row.timing : row.due_at === null ? db.prepare(dateTimingQuery('?')).get(row.loop_id)?.timing : null;
    const dateTiming = timing ? JSON.parse(timing) : null;
    return freeze({
      schemaVersion: 1,
      loopId: row.loop_id,
      kind: row.loop_kind,
      stableSubjectId: row.stable_subject_id,
      title: row.title,
      ...(row.topic_id === null ? {} : { topicId: row.topic_id }),
      state: row.state,
      ...(row.payment_state === null ? {} : { paymentState: row.payment_state }),
      ...(row.amount_minor === null ? {} : { amount: row.amount_minor, currency: row.currency }),
      ...(row.due_at === null ? {} : { dueAt: row.due_at }),
      ...(dateTiming?.due_date ? { dueDate: dateTiming.due_date, dueTimeZone: dateTiming.due_time_zone } : {}),
      ...(row.review_at === null ? {} : { reviewAt: row.review_at }),
      ...(row.expected_event === null ? {} : { expectedEvent: row.expected_event }),
      ...(Object.keys(attention).length === 0 ? {} : { attention }),
      evidenceObservationIds,
      revision: row.revision
    });
  }
  function storeObservation(db, observation) {
    const existingById = db.prepare('SELECT * FROM source_observations WHERE observation_id = ?').get(observation.observationId);
    const existingBySource = db.prepare('SELECT * FROM source_observations WHERE source_system = ? AND source_kind = ? AND external_source_id = ? AND source_version = ?').get(observation.source.system, observation.source.kind, observation.source.externalId, observation.source.version);
    const existing = existingById ?? existingBySource;
    if (existing && existing.observation_digest !== observation.digest) fail('open-loop-observation-conflict', 'An immutable source observation changed without a new source version.');
    if (existingById && existingBySource && existingById.observation_id !== existingBySource.observation_id) fail('open-loop-observation-conflict');
    if (observation.topicId && !db.prepare('SELECT 1 FROM topics WHERE topic_id = ?').get(observation.topicId)) fail('open-loop-topic-missing');
    if (observation.facts.supplierEvent && !db.prepare("SELECT 1 FROM topics WHERE topic_id = ? AND lifecycle = 'active'").get(observation.topicId)) {
      fail('open-loop-topic-inactive', 'The exact supplier Topic is no longer active.');
    }
    if (observation.facts.supplierEvent && observation.facts.sourceReferenceId && !db.prepare(`SELECT 1 FROM source_references
      WHERE reference_id = ? AND topic_id = ? AND source_system = 'obsidian' AND source_kind = 'note' AND last_observed_revision = ?`)
      .get(observation.facts.sourceReferenceId, observation.topicId, observation.facts.sourceReferenceVersion)) {
      fail('open-loop-supplier-evidence-stale', 'The supporting Note does not match the selected supplier evidence.');
    }
    if (!existing) db.prepare(`INSERT INTO source_observations (observation_id, source_system, source_kind, external_source_id, source_version, observation_type, occurred_at, observed_at, historical_baseline, topic_id, entity_refs_json, facts_json, observation_digest, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(observation.observationId, observation.source.system, observation.source.kind, observation.source.externalId, observation.source.version, observation.type, observation.occurredAt, observation.observedAt, observation.historicalBaseline ? 1 : 0, observation.topicId ?? null, JSON.stringify(observation.entityRefs), JSON.stringify(observation.facts), observation.digest, observation.observedAt);
    return { existing: Boolean(existing), observation: mapObservation(existing ?? db.prepare('SELECT * FROM source_observations WHERE observation_id = ?').get(observation.observationId)) };
  }
  function storeLoop(db, loop, expectedRevision, roles, updatedAt, userDecision = false) {
    const existing = db.prepare('SELECT * FROM open_loops WHERE loop_id = ?').get(loop.loopId);
    if ((existing?.revision ?? 0) !== expectedRevision) fail('open-loop-stale-revision', 'The open loop revision is stale.');
    if (userDecision && existing && hasBillActionBinding(db, loop.loopId)) {
      fail('open-loop-action-invalid', 'Review this linked action in Workboard.');
    }
    if (existing && !userDecision) {
      const attention = JSON.parse(existing.attention_json);
      if (attention.pendingClarificationId) fail('open-loop-clarification-pending',
        'The saved clarification must be interpreted or explicitly revised before source publication advances this item.');
      const retainedDecisionId = attention.priorUserActionOperationId;
      const prior = db.prepare(`SELECT json_extract(op.result_json, '$.followUpIntent.action') AS action,
          journal.state AS native_state,
          json_extract(op.result_json, '$.supportingNoteTarget.status') AS note_status,
          json_extract(op.result_json, '$.supportingNoteOutcome.status') AS note_outcome
        FROM open_loop_operations op
        JOIN source_observations observation ON observation.source_system = 'command-center'
          AND observation.source_kind IN ('user-decision', 'processor-interpretation')
          AND observation.external_source_id = op.logical_operation_id
          AND observation.observation_id = json_extract(op.result_json, '$.observation.observationId')
        LEFT JOIN operation_journal journal ON journal.logical_operation_id = json_extract(op.result_json, '$.followUpIntent.logicalOperationId')
        WHERE op.operation_kind = ? AND op.state = 'applied'
          AND json_extract(op.result_json, '$.loop.loopId') = ?
          AND (op.logical_operation_id = ? OR (? IS NULL AND json_extract(op.result_json, '$.loop.revision') = ?))
        ORDER BY op.created_at DESC, op.logical_operation_id DESC LIMIT 1`).get(CHANGE_OPERATION, loop.loopId,
        retainedDecisionId ?? null, retainedDecisionId ?? null, existing.revision);
      if (prior && (!['none', 'blocked', 'conflict', null].includes(prior.action) && prior.native_state !== 'applied'
        || prior.note_status === 'ready' && prior.note_outcome !== 'completed')) {
        fail('open-loop-follow-up-pending', 'The accepted follow-up must settle before this open loop can advance.');
      }
    }
    const owner = db.prepare('SELECT loop_id FROM open_loops WHERE loop_kind = ? AND stable_subject_id = ?').get(loop.kind, loop.stableSubjectId);
    if (owner && owner.loop_id !== loop.loopId) fail('open-loop-subject-conflict');
    if (loop.topicId && !db.prepare('SELECT 1 FROM topics WHERE topic_id = ?').get(loop.topicId)) fail('open-loop-topic-missing');
    if (loop.evidenceObservationIds.some(id => !db.prepare('SELECT 1 FROM source_observations WHERE observation_id = ?').get(id))) fail('open-loop-evidence-missing');
    if (loop.dueDate && !loop.evidenceObservationIds.some(id => {
      const facts = db.prepare('SELECT facts_json FROM source_observations WHERE observation_id = ?').get(id);
      if (!facts) return false;
      const value = JSON.parse(facts.facts_json);
      return value.dueDate === loop.dueDate && value.dueTimeZone === loop.dueTimeZone;
    })) fail('open-loop-evidence-missing', 'A date-only due date requires matching evidence with its timezone.');
    const oldEvidence = existing ? db.prepare('SELECT observation_id FROM open_loop_evidence WHERE loop_id = ?').all(loop.loopId).map(item => item.observation_id) : [];
    if (oldEvidence.some(id => !loop.evidenceObservationIds.includes(id))) fail('open-loop-evidence-removal', 'Evidence links are append-only.');
    const values = [loop.kind, loop.stableSubjectId, loop.title, loop.topicId ?? null, loop.state, loop.paymentState ?? null, loop.amount ?? null, loop.currency ?? null, loop.dueAt ?? null, loop.reviewAt ?? null, loop.expectedEvent ?? null, JSON.stringify(loop.attention ?? {}), loop.revision, updatedAt, loop.loopId];
    if (existing) db.prepare(`UPDATE open_loops SET loop_kind=?, stable_subject_id=?, title=?, topic_id=?, state=?, payment_state=?, amount_minor=?, currency=?, due_at=?, review_at=?, expected_event=?, attention_json=?, revision=?, updated_at=? WHERE loop_id=?`).run(...values);
    else db.prepare(`INSERT INTO open_loops (loop_kind, stable_subject_id, title, topic_id, state, payment_state, amount_minor, currency, due_at, review_at, expected_event, attention_json, revision, updated_at, loop_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(...values, updatedAt);
    for (const observationId of loop.evidenceObservationIds) db.prepare(`INSERT INTO open_loop_evidence (loop_id, observation_id, evidence_role, linked_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(loop_id, observation_id) DO UPDATE SET evidence_role=excluded.evidence_role`).run(loop.loopId, observationId, roles[observationId] ?? (existing ? 'update' : 'origin'), updatedAt);
    if (existing && !terminalCardStates.has(existing.state) && terminalCardStates.has(loop.state)) {
      const planned = db.prepare(`SELECT o.facts_json FROM open_loop_evidence e JOIN source_observations o ON o.observation_id = e.observation_id
        WHERE e.loop_id = ? AND o.topic_id = ? AND o.source_system = 'command-center' AND o.source_kind = 'attention-plan'`)
        .all(loop.loopId, loop.topicId ?? null);
      const reminder = planned.length === 1 && JSON.parse(planned[0].facts_json).plannedReminder;
      if (reminder?.channel === 'main-session' && ['once', 'daily'].includes(reminder.kind) && !reminderStop(db, loop.loopId)) {
        const stop = { schemaVersion: 1, status: 'stop-recorded', topicId: loop.topicId, loopId: loop.loopId, stoppedAt: updatedAt };
        receipt(db, reminderStopKey(loop.loopId), CHANGE_OPERATION, digest({ ...stop, revision: loop.revision }), stop, updatedAt);
      }
    }
    return { disposition: existing ? 'updated' : 'created', loop: mapLoop(db, db.prepare('SELECT * FROM open_loops WHERE loop_id = ?').get(loop.loopId)) };
  }
  function enforceInterpretationFence(db, fence, loopId, expectedRevision, observation) {
    closed(fence, ['clarificationObservationId', 'sourceKind', 'sourceExternalId', 'sourceVersion', 'outcomeId', 'processorVersion']);
    for (const key of ['clarificationObservationId', 'sourceKind', 'sourceExternalId', 'sourceVersion', 'outcomeId', 'processorVersion']) text(fence[key], key, key === 'sourceExternalId' ? 500 : 300);
    if (!['email', 'chat', 'note'].includes(fence.sourceKind) || observation.source.kind !== 'processor-interpretation') fail('open-loop-intent-invalid');
    const current = db.prepare('SELECT revision, attention_json FROM open_loops WHERE loop_id = ?').get(loopId);
    if (current?.revision !== expectedRevision) fail('open-loop-stale-revision');
    if (JSON.parse(current.attention_json).pendingClarificationId !== fence.clarificationObservationId) fail('open-loop-clarification-superseded');
    const clarification = db.prepare(`SELECT o.facts_json FROM open_loop_evidence e JOIN source_observations o ON o.observation_id = e.observation_id
      WHERE e.loop_id = ? AND o.observation_id = ? AND o.source_system = 'command-center' AND o.source_kind = 'user-clarification'
        AND json_extract(o.facts_json, '$.eventKind') = 'clarification-submitted'`).get(loopId, fence.clarificationObservationId);
    const capture = db.prepare(`SELECT 1 FROM open_loop_evidence e JOIN source_observations o ON o.observation_id = e.observation_id
      WHERE e.loop_id = ? AND o.source_system = 'command-center-capture' AND o.source_kind = ? AND o.external_source_id = ?
        AND json_extract(o.facts_json, '$.sourceVersion') = ? AND json_extract(o.facts_json, '$.obligationId') = ?`).get(loopId, fence.sourceKind, fence.sourceExternalId, fence.sourceVersion, fence.outcomeId);
    const outcome = db.prepare(`SELECT 1 FROM operation_journal WHERE operation_kind = ? AND state = 'applied'
      AND json_extract(result_identity, '$.sourceExternalId') = ? AND json_extract(result_identity, '$.sourceVersion') = ?
      AND json_extract(result_identity, '$.outcomeId') = ? AND json_extract(result_identity, '$.loopId') = ? LIMIT 1`)
      .get(`intake-outcome.${fence.sourceKind}.v1`, fence.sourceExternalId, fence.sourceVersion, fence.outcomeId, loopId);
    if (!clarification || !capture || !outcome) fail('open-loop-interpretation-source-conflict');
    const words = JSON.parse(clarification.facts_json);
    if (observation.facts.interpretationOf !== fence.clarificationObservationId
      || observation.facts.actorId !== words.actorId || observation.facts.rationale !== words.rationale
      || observation.facts.processorVersion !== fence.processorVersion) fail('open-loop-interpretation-source-conflict');
    const plans = db.prepare(`SELECT result_identity FROM operation_journal WHERE operation_kind = ? AND state = 'applied'
      AND json_extract(result_identity, '$.sourceExternalId') = ?`).all(`intake-source.${fence.sourceKind}.v1`, fence.sourceExternalId)
      .map(row => { try { return JSON.parse(row.result_identity); } catch { return null; } }).filter(Boolean);
    const accepted = plans.find(plan => plan.sourceVersion === fence.sourceVersion && plan.processorVersion === fence.processorVersion
      && plan.outcomes?.some(item => item.outcomeId === fence.outcomeId && ['obligation', 'decision'].includes(item.kind)));
    if (!accepted || plans.some(plan => plan.sourceVersion !== fence.sourceVersion
      && Date.parse(plan.observedAt) >= Date.parse(accepted.observedAt))) fail('open-loop-interpretation-source-conflict');
  }
  function followUpIntent(db, logicalOperationId, operationKind, loop) {
    if (!loop || !(operationKind.startsWith('decision-') || operationKind === 'payment-status')) return undefined;
    const referenceId = openLoopReminderReferenceId(loop.loopId);
    const row = db.prepare('SELECT * FROM source_references WHERE reference_id = ?').get(referenceId);
    if (!row && loop.expectedEvent === confirmedAppointmentEvent && operationKind === 'decision-correct-date') return undefined;
    const sourceReference = row ? { referenceId: row.reference_id, topicId: row.topic_id, sourceSystem: row.source_system,
      sourceKind: row.source_kind, externalSourceId: row.external_source_id } : null;
    const base = { schemaVersion: 1, logicalOperationId: openLoopReminderOperationId(logicalOperationId),
      loopId: loop.loopId, loopRevision: loop.revision, referenceId,
      ...(row?.last_observed_revision ? { expectedConfigRevision: row.last_observed_revision } : {}) };
    try {
      const plan = planOpenLoopReminder({ loop, sourceReference });
      if (!row && ['none', 'create'].includes(plan.action)) {
        const predecessorRow = db.prepare(`SELECT result_json FROM open_loop_operations
          WHERE state = 'applied' AND json_extract(result_json, '$.loop.loopId') = ?
            AND json_extract(result_json, '$.followUpIntent.action') = 'create'
          ORDER BY json_extract(result_json, '$.loop.revision') DESC LIMIT 1`).get(loop.loopId);
        const predecessor = predecessorRow && JSON.parse(predecessorRow.result_json)?.followUpIntent;
        if (predecessor) {
          return { ...base, action: plan.action === 'create' ? 'reschedule-pending-create' : 'cancel-pending-create',
            topicId: predecessor.topicId, ...(plan.declaration ? { declaration: plan.declaration } : {}),
            predecessor: { logicalOperationId: predecessor.logicalOperationId,
              loopRevision: predecessor.loopRevision, declaration: predecessor.declaration } };
        }
      }
      if (row && ['cancel', 'reschedule'].includes(plan.action)) {
        const predecessorRow = db.prepare(`SELECT json_extract(op.result_json, '$.followUpIntent.logicalOperationId') AS native_operation_id,
            json_extract(op.result_json, '$.followUpIntent.action') AS native_action, journal.state AS native_state
          FROM open_loop_operations op
          JOIN operation_journal journal ON journal.logical_operation_id = json_extract(op.result_json, '$.followUpIntent.logicalOperationId')
          WHERE op.state = 'applied' AND json_extract(op.result_json, '$.loop.loopId') = ?
            AND json_extract(op.result_json, '$.loop.revision') = ?
          ORDER BY op.created_at DESC LIMIT 1`).get(loop.loopId, loop.revision - 1);
        if (row.last_observed_revision && predecessorRow?.native_action === 'reschedule'
          && ['pending', 'unknown', 'not-applied'].includes(predecessorRow.native_state)) {
          return { ...base, action: plan.action === 'cancel' ? 'cancel-after-update' : 'reschedule-after-update',
            topicId: plan.topicId, ...(plan.declaration ? { declaration: plan.declaration } : {}),
            predecessor: { logicalOperationId: predecessorRow.native_operation_id,
              expectedConfigRevision: row.last_observed_revision } };
        }
      }
      if (['cancel', 'reschedule'].includes(plan.action) && !row?.last_observed_revision) {
        return { ...base, action: 'conflict', reason: 'scheduler-revision-unavailable' };
      }
      return { ...base, action: plan.action, ...(plan.topicId ? { topicId: plan.topicId } : {}),
        ...(plan.declaration ? { declaration: plan.declaration } : {}), ...(plan.reason ? { reason: plan.reason } : {}) };
    } catch {
      // A user decision must still commit when its existing native Reminder
      // binding is inconsistent; follow-up remains a visible conflict.
      return { ...base, action: 'conflict', reason: 'reminder-binding-conflict' };
    }
  }
  function supportingNoteTarget(db, operationKind, loop) {
    if (!loop || !(operationKind.startsWith('decision-') || operationKind === 'payment-status')) return undefined;
    const selected = selectSupportingNoteTarget({ loop,
      observations: loop.evidenceObservationIds.map(id => mapObservation(db.prepare('SELECT * FROM source_observations WHERE observation_id = ?').get(id))),
      getSourceReference: id => {
        const row = db.prepare('SELECT * FROM source_references WHERE reference_id = ?').get(id);
        return row && { referenceId: row.reference_id, topicId: row.topic_id, sourceSystem: row.source_system,
          sourceKind: row.source_kind, observedRevision: row.last_observed_revision };
      } });
    return selected.status === 'none' ? undefined : selected;
  }

  function storeOutlookReader(db, observation, logicalOperationId, { mailboxId, folderId, webLink }) {
    const locator = { schemaVersion: 1, sourceExternalId: scopedMailboxReaderIdentity(mailboxId, folderId, observation.source),
      sourceVersion: observation.source.version, messageId: observation.source.externalId, observedAt: observation.observedAt,
      status: webLink ? 'available' : 'unavailable', ...(webLink ? { webLink: validatedOutlookWebLink(webLink) } : {}) };
    db.prepare(`INSERT INTO operation_journal (logical_operation_id, transport_request_id, intent_digest, operation_kind,
      state, result_status, result_identity, observed_revision, created_at, updated_at)
      VALUES (?, ?, ?, 'email-reader.locator.v1', 'applied', ?, ?, ?, ?, ?)
      ON CONFLICT(logical_operation_id) DO NOTHING`)
      .run(emailReaderLocatorOperationId(locator), logicalOperationId, `sha256:${digest(locator)}`, webLink ? 'unverified' : 'unavailable',
        JSON.stringify(locator), locator.messageId, locator.observedAt, locator.observedAt);
  }

  installSupplierOutbound(service, { mutate, inspect, fail, storeObservation, storeLoop, mapLoop, storeOutlookReader });
  installResearchEquipment(service, { mutate, inspect, fail });

  function planRevisionTarget(db, planId, stepId, { topicId, referenceId, sessionId }) {
    const stepKey = digest([topicId, referenceId, sessionId, planId, stepId]);
    const legacyKey = digest([topicId, planId, stepId]);
    // Retain legacy plan cards only where their recorded origin matches this Conversation.
    const record = db.prepare(`SELECT l.*, o.facts_json AS plan_origin FROM open_loops l
      JOIN open_loop_evidence e ON e.loop_id = l.loop_id
      JOIN source_observations o ON o.observation_id = e.observation_id
      WHERE l.loop_id IN (?, ?) AND l.topic_id = ? AND l.loop_kind = 'general'
        AND o.topic_id = l.topic_id AND o.source_system = 'command-center' AND o.source_kind = 'attention-plan'
        AND l.loop_id = 'open-loop:' || o.external_source_id
        AND json_extract(o.facts_json, '$.referenceId') = ? AND json_extract(o.facts_json, '$.sessionId') = ?
      ORDER BY l.loop_id = ? DESC LIMIT 1`)
      .get(`open-loop:${stepKey}`, `open-loop:${legacyKey}`, topicId, referenceId, sessionId, `open-loop:${stepKey}`);
    if (!record) return { status: 'no-existing-card', stepKey };
    const { plan_origin: originJson, ...card } = record;
    const origin = JSON.parse(originJson);
    const baseline = db.prepare(`SELECT MAX(json_extract(o.facts_json, '$.planCardRevision')) AS revision
      FROM source_observations o JOIN open_loop_evidence e ON e.observation_id = o.observation_id
      WHERE e.loop_id = ? AND o.source_system = 'command-center' AND o.source_kind = 'attention-plan-revision'`).get(card.loop_id).revision ?? 1;
    const status = ['resolved', 'cancelled'].includes(card.state) ? 'finished'
      : card.revision === baseline && card.state === 'confirmed' ? 'available' : 'changed-outside-plan';
    return { status, revision: card.revision, card, origin };
  }

  service.readAttentionPlanRevisionTargets = (draft, binding) => {
    if (typeof draft?.planId !== 'string' || !Array.isArray(draft.steps) || draft.steps.length > maxSteps) return new Map();
    return inspect(db => new Map(draft.steps.flatMap(step => {
      if (step?.revise !== true || typeof step.stepId !== 'string') return [];
      const stepId = step.stepId.trim();
      const { status, revision } = planRevisionTarget(db, draft.planId.trim(), stepId, binding);
      return [[stepId, { status, ...(revision === undefined ? {} : { revision }) }]];
    })));
  };

  function completedAttentionPlanDependencies(db, draft, binding) {
    if (typeof draft?.planId !== 'string' || !Array.isArray(draft.steps) || draft.steps.length > maxSteps) return new Map();
    const requested = new Set();
    for (const step of draft.steps) {
      if (!Array.isArray(step?.dependsOn) || step.dependsOn.length >= maxSteps) continue;
      for (const dependency of step.dependsOn) {
        if (typeof dependency === 'string' && dependency.length <= 64) requested.add(dependency.trim());
      }
    }
    const completed = new Map();
    for (const id of requested) {
      const target = planRevisionTarget(db, draft.planId.trim(), id, binding);
      if (target.card?.state === 'resolved') completed.set(id, target.revision);
    }
    return completed;
  }

  service.readCompletedAttentionPlanDependencies = (draft, binding) =>
    inspect(db => completedAttentionPlanDependencies(db, draft, binding));

  function planRevisionReason(db, target, step) {
    const { card, origin, status } = target;
    if (status !== 'available') return status;
    if (step.readiness !== 'ready-for-review') return step.readiness;
    if (digest(step.reminder) !== digest(origin.plannedReminder ?? { kind: 'none' })) return 'reminder-change-requires-review';
    if (step.note && (step.note.referenceId !== origin.linkedNote?.referenceId || step.note.heading !== origin.linkedNote.heading)) return 'different-linked-note';
    const loop = mapLoop(db, card);
    const previousRevision = db.prepare(`SELECT o.facts_json AS facts FROM open_loop_evidence e
      JOIN source_observations o ON o.observation_id = e.observation_id
      WHERE e.loop_id = ? AND o.source_system = 'command-center' AND o.source_kind = 'attention-plan-revision'
      ORDER BY json_extract(o.facts_json, '$.planCardRevision') DESC LIMIT 1`).get(loop.loopId);
    const previous = previousRevision ? JSON.parse(previousRevision.facts) : origin;
    const dueUnchanged = step.due.kind === 'timed' ? Date.parse(loop.dueAt) === Date.parse(step.due.at)
      : step.due.kind === 'all-day' ? loop.dueDate === step.due.date && loop.dueTimeZone === step.due.timeZone
        : loop.dueAt === undefined && loop.dueDate === undefined;
    if (step.title === loop.title && step.completionCondition === previous.completionCondition && dueUnchanged &&
        digest(previous.planned ?? { kind: 'none' }) === digest(step.planned ?? { kind: 'none' })) return 'unchanged';
  }

  service.readAttentionPlanRevisionReason = (planId, step, binding) => inspect(db =>
    planRevisionReason(db, planRevisionTarget(db, planId, step.stepId, binding), step));

  function reviseAttentionPlanCard(db, target, step, logicalOperationId, previewDigest, confirmedAt, principalId) {
    const { dueAt: _dueAt, dueDate: _dueDate, dueTimeZone: _dueTimeZone, ...loop } = mapLoop(db, target.card);
    const { plannedAt: _plannedAt, plannedDate: _plannedDate, plannedTimeZone: _plannedTimeZone, ...attention } = loop.attention ?? {};
    const revision = loop.revision + 1;
    const dateTiming = step.due.kind === 'all-day' ? { dueDate: step.due.date, dueTimeZone: step.due.timeZone } : {};
    const observation = normalizeObservation({ schemaVersion: 1,
      observationId: `attention-plan-revision:${digest([logicalOperationId, loop.loopId])}`,
      source: { system: 'command-center', kind: 'attention-plan-revision', externalId: loop.loopId, version: previewDigest },
      type: 'general', occurredAt: confirmedAt, observedAt: confirmedAt, historicalBaseline: false, topicId: loop.topicId, entityRefs: [],
      facts: { planCardRevision: revision, principalId, completionCondition: step.completionCondition, planned: step.planned ?? { kind: 'none' }, ...dateTiming } });
    storeObservation(db, observation);
    const next = normalizeLoop({ ...loop, title: step.title, revision, ...dateTiming,
      ...(step.due.kind === 'timed' ? { dueAt: step.due.at } : {}),
      attention: { ...attention, ...attentionPlanTiming(step.planned) },
      evidenceObservationIds: [...loop.evidenceObservationIds, observation.observationId] });
    return storeLoop(db, next, target.revision, { [observation.observationId]: 'update' }, confirmedAt).loop;
  }

  function assertAttentionConversationBinding(db, { topicId, referenceId, sessionId, expectedTopicRevision }) {
    const retained = db.prepare(`SELECT t.revision FROM topics t
      JOIN source_references r ON r.topic_id = t.topic_id
      JOIN session_state s ON s.reference_id = r.reference_id
      WHERE t.topic_id = ? AND t.lifecycle = 'active' AND t.para_category <> 'archive'
        AND r.reference_id = ? AND r.source_system = 'openclaw' AND r.source_kind = 'session'
        AND s.session_id = ? AND s.status = 'open'`).get(topicId, referenceId, sessionId);
    if (retained?.revision !== expectedTopicRevision) fail('conflict', 'The original Topic or Conversation binding changed.');
  }

  // A signed confirmation adapter supplies this authority. The model-facing
  // preview has no access to the command or to the operation journal.
  function preparePlanConfirmation(input, authority) {
    const value = closed(input, ['logicalOperationId', 'previewDigest', 'draft']);
    const logicalOperationId = text(value.logicalOperationId, 'logicalOperationId');
    if (typeof value.previewDigest !== 'string' || !/^sha256:[a-f0-9]{64}$/u.test(value.previewDigest)) fail('invalid-request', 'The exact preview digest is required.');
    if (typeof authority?.assertCurrent !== 'function') fail('unauthenticated', 'Current plan confirmation authority is required.');
    const principalId = text(authority.principalId, 'principalId');
    const topicId = text(authority.topicId, 'topicId');
    const sessionId = text(authority.sessionId, 'sessionId');
    const referenceId = text(authority.referenceId, 'referenceId');
    const expectedTopicRevision = authority.expectedTopicRevision;
    if (!Number.isSafeInteger(expectedTopicRevision) || expectedTopicRevision < 0) fail('invalid-request', 'The original Topic revision is required.');
    const assertCurrent = () => {
      if (authority.assertCurrent()?.then) fail('unauthenticated', 'Plan confirmation authority must be synchronous.');
    };
    const assertBinding = db => assertAttentionConversationBinding(db, { topicId, referenceId, sessionId, expectedTopicRevision });
    const intentDigest = digest({ operationKind: CONFIRM_PLAN_OPERATION, principalId, topicId, sessionId, referenceId, expectedTopicRevision, previewDigest: value.previewDigest, draft: canonical(value.draft) });
    return { value, logicalOperationId, principalId, topicId, sessionId, referenceId, assertCurrent, assertBinding, intentDigest };
  }
  function replayPlanConfirmation(command) {
    const { assertCurrent, assertBinding, logicalOperationId, intentDigest } = command;
    assertCurrent();
    const existing = inspect(db => { assertBinding(db); return operation(db, logicalOperationId, CHANGE_OPERATION, intentDigest); });
    assertCurrent();
    return existing;
  }
  service.getAttentionPlanConfirmationReceipt = (input, authority) => replayPlanConfirmation(preparePlanConfirmation(input, authority));
  service.confirmAttentionPlanCards = (input, authority, { clock = Date.now } = {}) => {
    const command = preparePlanConfirmation(input, authority);
    const { value, logicalOperationId, principalId, topicId, sessionId, referenceId, assertCurrent, assertBinding, intentDigest } = command;
    const existing = replayPlanConfirmation(command);
    if (existing) return existing;
    const confirmedAt = new Date(clock()).toISOString();
    const revisionTargets = service.readAttentionPlanRevisionTargets(value.draft, authority);
    const completedDependencies = service.readCompletedAttentionPlanDependencies(value.draft, authority);
    const preview = previewAttentionPlan(value.draft, Date.parse(confirmedAt), {
      preservedStepIds: service.readPreservedAttentionPlanSteps(value.draft, authority), revisionTargets, completedDependencies,
      canScheduleReminder: authority.canScheduleReminder
    });
    if (preview.previewDigest !== value.previewDigest) fail('conflict', 'The draft differs from the reviewed preview.');
    return mutate(null, db => {
      assertCurrent();
      assertBinding(db);
      const replay = operation(db, logicalOperationId, CHANGE_OPERATION, intentDigest);
      if (replay) return replay;
      if (digest([...completedAttentionPlanDependencies(db, value.draft, authority)]) !== digest([...completedDependencies])) {
        fail('conflict', 'A reviewed plan dependency changed.');
      }
      const steps = preview.steps.map(step => {
        const target = planRevisionTarget(db, preview.planId, step.stepId, authority);
        const existingLoop = target.card;
        if (step.revise) {
          const reviewed = revisionTargets.get(step.stepId);
          if (!reviewed || target.status !== reviewed.status || target.revision !== reviewed.revision) fail('conflict', 'The reviewed plan card changed.');
          if (!existingLoop) return { stepId: step.stepId, status: 'unavailable', reason: target.status };
          const reason = planRevisionReason(db, target, step);
          if (!reason) {
            const revised = reviseAttentionPlanCard(db, target, step, logicalOperationId, value.previewDigest, confirmedAt, principalId);
            return { stepId: step.stepId, status: 'revised', loopId: revised.loopId, revision: revised.revision };
          }
          return { stepId: step.stepId, status: 'preserved', loopId: existingLoop.loop_id, revision: existingLoop.revision,
            reason };
        }
        if (existingLoop) return { stepId: step.stepId, status: 'preserved', loopId: existingLoop.loop_id, revision: existingLoop.revision };
        if (step.readiness !== 'ready-for-review') return { stepId: step.stepId, status: step.readiness,
          dependsOn: step.dependsOn, ...(step.deferReason ? { reason: step.deferReason } : {}) };
        const { stepKey } = target;
        const stableSubjectId = `attention-plan:${stepKey}`;
        const note = step.note && authority.noteLinks?.get(step.stepId);
        if (step.note) {
          if (typeof authority.assertNotesCurrent !== 'function' || authority.assertNotesCurrent()?.then) {
            fail('unauthenticated', 'Current linked Note revision authority is required.');
          }
          if (note?.referenceId !== step.note.referenceId || note.observedRevision !== step.note.observedRevision || note.heading !== step.note.heading) {
            fail('conflict', 'The linked Note differs from the reviewed preview.');
          }
        }
        const observation = normalizeObservation({
          schemaVersion: 1, observationId: `attention-plan-observation:${stepKey}`,
          source: { system: 'command-center', kind: 'attention-plan', externalId: stepKey, version: value.previewDigest },
          type: 'general', occurredAt: confirmedAt, observedAt: confirmedAt, historicalBaseline: false, topicId, entityRefs: [],
          facts: { planId: preview.planId, stepId: step.stepId, referenceId, sessionId, completionCondition: step.completionCondition,
            ...(note ? { linkedNote: note } : {}),
            ...(step.reminder.kind === 'none' ? {} : { plannedReminder: step.reminder, reminderTitle: step.title, reminderPayloadVersion: 1 }),
            ...(step.planned ? { planned: step.planned } : {}),
            ...(step.due.kind === 'all-day' ? { dueDate: step.due.date, dueTimeZone: step.due.timeZone } : {}) }
        });
        storeObservation(db, observation);
        const loop = normalizeLoop({
          schemaVersion: 1, loopId: `open-loop:${stepKey}`, kind: 'general', stableSubjectId,
          title: step.title, topicId, state: 'confirmed', revision: 1,
          ...(step.due.kind === 'timed' ? { dueAt: step.due.at } : step.due.kind === 'all-day' ? { dueDate: step.due.date, dueTimeZone: step.due.timeZone } : {}),
          attention: { actions: ['Open source', 'Plan', 'Start', 'Complete'], activated: false, currentEvidence: true, provenance: 'explicit',
            ...attentionPlanTiming(step.planned) },
          evidenceObservationIds: [observation.observationId]
        });
        const { loop: applied } = storeLoop(db, loop, 0, {}, confirmedAt);
        return { stepId: step.stepId, status: 'created', loopId: applied.loopId, revision: applied.revision, ...(note ? { note } : {}),
          reminder: step.reminder.kind === 'none' ? { status: 'none' } : { status: 'unavailable', reason: 'native-plan-reminder-not-connected' } };
      });
      const result = receipt(db, logicalOperationId, CHANGE_OPERATION, intentDigest, {
        schemaVersion: 1, status: 'cards-recorded', planId: preview.planId, topicId, confirmedAt, steps,
        ...(preview.reminderPublicationAllowed === false ? { reminderPublicationAllowed: false } : {})
      }, confirmedAt);
      assertCurrent();
      if (steps.some(step => step.status === 'created' && step.note)) authority.assertNotesCurrent();
      return result;
    });
  };

  function reminderStop(db, loopId) {
    const row = db.prepare('SELECT result_json FROM open_loop_operations WHERE logical_operation_id = ? AND operation_kind = ?').get(reminderStopKey(loopId), CHANGE_OPERATION);
    return row ? freeze(JSON.parse(row.result_json)) : null;
  }
  service.getAttentionPlanReminderStop = loopId => inspect(db => reminderStop(db, loopId));
  service.getAttentionPlanReminderChange = logicalOperationId => inspect(db => {
    const row = db.prepare('SELECT result_json FROM open_loop_operations WHERE logical_operation_id = ? AND operation_kind = ?')
      .get(reminderRescheduleKey(logicalOperationId), CHANGE_OPERATION);
    return row ? freeze(JSON.parse(row.result_json)) : null;
  });

  service.recordAttentionPlanReminderChange = (accepted, assertCurrent) => {
    const key = reminderRescheduleKey(accepted.nativeIntent.logicalOperationId);
    const intentDigest = digest(accepted);
    return mutate(null, db => {
      assertCurrent();
      const existing = operation(db, key, CHANGE_OPERATION, intentDigest);
      if (existing) return existing;
      if (reminderStop(db, accepted.loopId)) fail('conflict', 'The linked Reminder has an accepted stop.');
      const result = receipt(db, key, CHANGE_OPERATION, intentDigest, accepted, new Date().toISOString());
      assertCurrent();
      return result;
    });
  };

  function attentionOutcomeTarget(db, input, authority) {
    authority.assertCurrent();
    const { topicId, referenceId, sessionId } = authority;
    const { loopId } = input;
    const card = db.prepare(`SELECT l.*, t.revision AS topic_revision FROM open_loops l JOIN topics t ON t.topic_id = l.topic_id
      JOIN source_references r ON r.topic_id = t.topic_id JOIN session_state s ON s.reference_id = r.reference_id
      WHERE l.loop_id = ? AND l.loop_kind = 'general' AND t.topic_id = ? AND t.lifecycle = 'active' AND t.para_category <> 'archive'
        AND r.reference_id = ? AND r.source_system = 'openclaw' AND r.source_kind = 'session' AND s.session_id = ? AND s.status = 'open'`)
      .get(loopId, topicId, referenceId, sessionId);
    const origins = db.prepare(`SELECT o.facts_json FROM source_observations o JOIN open_loop_evidence e ON e.observation_id = o.observation_id
      WHERE e.loop_id = ? AND o.topic_id = ? AND o.source_system = 'command-center' AND o.source_kind = 'attention-plan'`).all(loopId, topicId);
    const origin = origins.length === 1 ? JSON.parse(origins[0].facts_json) : null;
    if (!card || origin?.referenceId !== referenceId || origin.sessionId !== sessionId) fail('conflict', 'The exact Attention card or Conversation changed.');
    return { card, origin };
  }

  function attentionOutcomeDigest(input, { topicId, referenceId, sessionId, principalId }) {
    return digest({ operationKind: RECORD_PLAN_OUTCOME_OPERATION, input, topicId, referenceId, sessionId, principalId });
  }

  service.getAttentionPlanOutcomeReceipt = (input, authority) => inspect(db => {
    attentionOutcomeTarget(db, input, authority);
    return operation(db, input.logicalOperationId, CHANGE_OPERATION, attentionOutcomeDigest(input, authority));
  });

  const outcomePoolHead = originalId => `attention-pool-save:${originalId}`;
  function poolSaveHead(db, originalId) {
    const row = db.prepare('SELECT result_json FROM open_loop_operations WHERE logical_operation_id = ? AND operation_kind = ?')
      .get(outcomePoolHead(originalId), CHANGE_OPERATION);
    return row ? freeze(JSON.parse(row.result_json)) : null;
  }
  service.getAttentionPoolSaveHead = originalId => inspect(db => poolSaveHead(db, originalId));

  function readAttentionPoolRecovery(db, input, authority) {
    const { card, origin } = attentionOutcomeTarget(db, input, authority);
    const candidates = db.prepare(`SELECT op.result_json FROM open_loop_evidence e
      JOIN source_observations o ON o.observation_id = e.observation_id
      JOIN open_loop_operations op ON op.logical_operation_id = o.external_source_id AND op.operation_kind = ?
      WHERE e.loop_id = ? AND o.source_system = 'command-center' AND o.source_kind = 'attention-plan-outcome'
        AND json_extract(o.facts_json, '$.principalId') = ? AND json_extract(op.result_json, '$.revision') = ?
        AND json_type(op.result_json, '$.poolIntent') = 'object' LIMIT 2`)
      .all(CHANGE_OPERATION, input.loopId, authority.principalId, card.revision);
    if (candidates.length !== 1) return null;
    const recorded = JSON.parse(candidates[0].result_json);
    const originalId = recorded.poolIntent.poolLogEntry.id;
    const retained = poolSaveHead(db, originalId) ?? recorded.poolIntent;
    const prior = db.prepare('SELECT state FROM operation_journal WHERE logical_operation_id = ?').get(retained.logicalOperationId);
    if (prior && prior.state !== 'not-applied' || retained.referenceId !== origin.linkedNote?.referenceId) return null;
    return { recorded, retained, originalId, topicRevision: card.topic_revision };
  }
  service.readAttentionPoolRecovery = (input, authority) => inspect(db => readAttentionPoolRecovery(db, input, authority));
  const outcomePoolRetry = input => `attention-pool-retry:${input.logicalOperationId}`;
  const outcomePoolRetryDigest = (input, authority) => digest({ input, principalId: authority.principalId, sessionId: authority.sessionId });
  service.getAttentionPoolRecoveryReceipt = (input, authority) => inspect(db => {
    attentionOutcomeTarget(db, input, authority);
    return operation(db, outcomePoolRetry(input), CHANGE_OPERATION, outcomePoolRetryDigest(input, authority));
  });

  service.recordAttentionPoolRecovery = (input, authority, prepared) => mutate(null, db => {
    attentionOutcomeTarget(db, input, authority);
    const id = outcomePoolRetry(input);
    const intentDigest = outcomePoolRetryDigest(input, authority);
    const saved = operation(db, id, CHANGE_OPERATION, intentDigest);
    if (saved) return saved;
    const recovery = readAttentionPoolRecovery(db, input, authority);
    if (!recovery || recovery.originalId !== input.originalId || recovery.retained.logicalOperationId !== input.supersedes ||
        recovery.recorded.revision !== input.expectedRevision || recovery.topicRevision !== input.expectedTopicRevision ||
        prepared?.topicId !== recovery.recorded.topicId || prepared.referenceId !== recovery.retained.referenceId ||
        prepared.expectedRevision !== input.observedRevision || prepared.expectedTopicRevision !== input.expectedTopicRevision ||
        prepared.logicalOperationId !== supportingNoteOperationId(input.logicalOperationId) ||
        digest(prepared.poolLogEntry) !== digest(recovery.retained.poolLogEntry)) {
      fail('conflict', 'The reviewed Pool Log or saved outcome changed.');
    }
    authority.assertNoteCurrent();
    const at = new Date().toISOString();
    const key = outcomePoolHead(recovery.originalId);
    if (poolSaveHead(db, recovery.originalId)) {
      db.prepare('UPDATE open_loop_operations SET result_json = ? WHERE logical_operation_id = ? AND operation_kind = ?')
        .run(JSON.stringify(prepared), key, CHANGE_OPERATION);
    } else receipt(db, key, CHANGE_OPERATION, digest(recovery.originalId), prepared, at);
    const result = receipt(db, id, CHANGE_OPERATION, intentDigest, { ...recovery.recorded, poolIntent: prepared }, at);
    authority.assertNoteCurrent();
    authority.assertCurrent();
    return result;
  });

  service.recordAttentionPlanOutcome = (input, authority, poolIntent, { clock = Date.now } = {}) => {
    const { logicalOperationId, loopId, expectedRevision, expectedTopicRevision, outcome } = input;
    const { topicId, principalId } = authority;
    const intentDigest = attentionOutcomeDigest(input, authority);
    const observedAt = new Date(clock()).toISOString();
    return mutate(null, db => {
      const { card, origin } = attentionOutcomeTarget(db, input, authority);
      const prior = operation(db, logicalOperationId, CHANGE_OPERATION, intentDigest);
      if (prior) return prior;
      if (card.revision !== expectedRevision || card.topic_revision !== expectedTopicRevision || ['resolved', 'cancelled'].includes(card.state)) {
        fail('conflict', 'The reviewed card or Topic revision changed.');
      }
      if (outcome.reviewAt && outcome.reviewAt <= observedAt || outcome.pool && outcome.pool.entry.at > observedAt) {
        fail('invalid-request', 'The reported occurrence or review date is outside the allowed time range.');
      }
      if (outcome.pool && (!poolIntent || poolIntent.topicId !== topicId || poolIntent.referenceId !== origin.linkedNote?.referenceId ||
          poolIntent.expectedRevision !== outcome.pool.observedRevision || poolIntent.expectedTopicRevision !== expectedTopicRevision ||
          digest(poolIntent.poolLogEntry) !== digest(outcome.pool.entry) || typeof authority.assertNoteCurrent !== 'function')) {
        fail('conflict', 'The prepared Pool Log entry does not match the approved source and outcome.');
      }
      authority.assertNoteCurrent?.();
      const loop = mapLoop(db, card);
      if (loop.attention?.pendingClarificationId) fail('conflict', 'Resolve the pending clarification before recording an outcome.');
      const observation = normalizeObservation({ schemaVersion: 1, observationId: `attention-plan-outcome:${logicalOperationId}`,
        source: { system: 'command-center', kind: 'attention-plan-outcome', externalId: logicalOperationId, version: '1' },
        type: 'general', occurredAt: outcome.pool?.entry.at ?? observedAt, observedAt, historicalBaseline: false, topicId, entityRefs: [],
        facts: { kind: outcome.kind, detail: outcome.detail, principalId, ...(outcome.pool ? { poolLogEntryId: outcome.pool.entry.id } : {}) } });
      storeObservation(db, observation);
      const state = outcome.kind === 'checked-no-action' && origin.plannedReminder?.kind === 'daily' ? loop.state
        : { done: 'resolved', 'checked-no-action': 'resolved', skipped: 'cancelled', deferred: 'waiting', blocked: 'waiting' }[outcome.kind] ?? loop.state;
      const next = normalizeLoop({ ...loop, state, revision: loop.revision + 1,
        ...(outcome.reviewAt ? { reviewAt: outcome.reviewAt } : {}), evidenceObservationIds: [...loop.evidenceObservationIds, observation.observationId] });
      const changed = storeLoop(db, next, expectedRevision, { [observation.observationId]: ['resolved', 'cancelled'].includes(state) ? 'resolution' : 'update' }, observedAt, true);
      const result = receipt(db, logicalOperationId, CHANGE_OPERATION, intentDigest, { schemaVersion: 1, status: 'outcome-recorded',
        topicId, loopId, revision: changed.loop.revision, state, outcome: outcome.kind, observedAt, ...(poolIntent ? { poolIntent } : {}) }, observedAt);
      authority.assertCurrent();
      authority.assertNoteCurrent?.();
      return result;
    });
  };

  // Persist the stop before contacting Cron. Any delayed add observes this fence.
  service.recordAttentionPlanReminderStop = ({ loopId, expectedRevision, logicalOperationId }, authority) => {
    const { topicId, sessionId, referenceId, principalId, assertCurrent } = authority;
    const intent = { operationKind: STOP_PLAN_REMINDERS_OPERATION, loopId, expectedRevision, sessionId, referenceId, principalId, topicId };
    const intentDigest = digest(intent);
    return mutate(null, db => {
      assertCurrent();
      const card = db.prepare(`SELECT l.revision FROM open_loops l JOIN topics t ON t.topic_id = l.topic_id
        JOIN source_references r ON r.topic_id = t.topic_id JOIN session_state s ON s.reference_id = r.reference_id
        WHERE l.loop_id = ? AND t.topic_id = ? AND t.lifecycle = 'active' AND t.para_category <> 'archive'
          AND r.reference_id = ? AND s.session_id = ? AND s.status = 'open'`).get(loopId, topicId, referenceId, sessionId);
      if (!card) fail('conflict', 'The authorized card or Conversation is unavailable.');
      const prior = operation(db, logicalOperationId, CHANGE_OPERATION, intentDigest);
      if (prior) return prior;
      if (card.revision !== expectedRevision) fail('conflict', 'The card changed before stopping its reminders.');
      const origins = db.prepare(`SELECT o.facts_json FROM source_observations o JOIN open_loop_evidence e ON e.observation_id = o.observation_id
        WHERE e.loop_id = ? AND o.topic_id = ? AND o.source_system = 'command-center' AND o.source_kind = 'attention-plan'`).all(loopId, topicId);
      const facts = origins.length === 1 ? JSON.parse(origins[0].facts_json) : null;
      const stopped = reminderStop(db, loopId);
      if (!facts || facts.referenceId !== referenceId || facts.sessionId !== sessionId || facts.plannedReminder?.channel !== 'main-session' ||
          facts.plannedReminder.kind !== 'daily' && !stopped) {
        fail('invalid-request', 'The card has no authorized Reminder stop to apply in this Conversation.');
      }
      const key = reminderStopKey(loopId);
      const at = new Date().toISOString();
      const result = stopped ?? { schemaVersion: 1, status: 'stop-recorded', topicId, loopId, stoppedAt: at };
      if (!stopped) receipt(db, key, CHANGE_OPERATION, intentDigest, result, at);
      const response = receipt(db, logicalOperationId, CHANGE_OPERATION, intentDigest, result, at);
      assertCurrent();
      return response;
    });
  };

  service.applyOpenLoopChange = (input, intakeFence) => {
    const value = closed(input, ['schemaVersion', 'logicalOperationId', 'operationKind', 'intent', 'expectedRevision', 'observation', 'loop', 'evidenceRoles', 'updatedAt', 'interpretationFence']);
    if (value.schemaVersion !== 1 || !Number.isSafeInteger(value.expectedRevision) || value.expectedRevision < 0) fail('open-loop-intent-invalid');
    const logicalOperationId = text(value.logicalOperationId, 'logicalOperationId');
    const operationKind = text(value.operationKind, 'operationKind', 100);
    const observation = normalizeObservation(value.observation);
    const loop = value.loop === null ? null : normalizeLoop(value.loop);
    if (loop && loop.revision !== value.expectedRevision + 1) fail('open-loop-revision-invalid');
    const roles = value.evidenceRoles ?? {};
    if (!roles || typeof roles !== 'object' || Array.isArray(roles) || Object.values(roles).some(role => !evidenceRoles.has(role)) || loop && Object.keys(roles).some(id => !loop.evidenceObservationIds.includes(id))) fail('open-loop-intent-invalid');
    const intent = { schemaVersion: 1, logicalOperationId, operationKind, intent: canonical(value.intent) };
    const intentDigest = digest(intent);
    const updatedAt = now(value.updatedAt ?? observation.observedAt);
    return mutate(null, db => {
      if (intakeFence) {
        intakeFence.assertCurrent();
        const topic = db.prepare("SELECT revision FROM topics WHERE topic_id = ? AND lifecycle = 'active' AND para_category <> 'archive'")
          .get(intakeFence.topicId);
        if (operationKind !== 'message-intake' || topic?.revision !== intakeFence.revision ||
            observation.topicId && observation.topicId !== intakeFence.topicId) fail('conflict', 'The mailbox Topic changed before recording.');
      }
      const replay = operation(db, logicalOperationId, CHANGE_OPERATION, intentDigest);
      if (operationKind === 'commitment.capture.v1') assertMissingEmailDestination(service, value.intent);
      if (value.intent?.sourceKind === 'chat' || observation.source.system === 'command-center-capture' && observation.source.kind === 'chat') {
        if (operationKind !== 'commitment.capture.v1') fail('open-loop-intent-invalid');
        assertAcceptedChatEffect(service, value.intent, 'capture');
      }
      if (replay) return replay;
      if (value.interpretationFence) enforceInterpretationFence(db, value.interpretationFence, loop.loopId, value.expectedRevision, observation);
      const stored = storeObservation(db, observation);
      if (stored.existing && value.intent?.selectedSource && operationKind === 'commitment.capture.v1') {
        const current = mapLoop(db, db.prepare('SELECT * FROM open_loops WHERE loop_id = ?').get(loop.loopId));
        if (!current?.evidenceObservationIds.includes(observation.observationId)) fail('open-loop-observation-conflict');
        return receipt(db, logicalOperationId, CHANGE_OPERATION, intentDigest, {
          schemaVersion: 1, disposition: 'duplicate', observation: stored.observation, loop: current
        }, updatedAt);
      }
      const changed = loop ? storeLoop(db, loop, value.expectedRevision, roles, updatedAt,
        operationKind.startsWith('decision-') || operationKind === 'payment-status' || operationKind === 'clarification-submit') : null;
      if (operationKind === 'clarification-submit' && changed?.loop.attention?.priorUserActionOperationId) {
        const predecessorId = changed.loop.attention.priorUserActionOperationId;
        const prior = db.prepare('SELECT result_json FROM open_loop_operations WHERE logical_operation_id = ? AND operation_kind = ? AND state = ?')
          .get(predecessorId, CHANGE_OPERATION, 'applied');
        if (prior) {
          const result = JSON.parse(prior.result_json);
          if (result.loop?.loopId === changed.loop.loopId && result.supportingNoteTarget?.status === 'ready'
            && result.supportingNoteOutcome?.status !== 'completed' && result.supportingNoteOutcome?.status !== 'conflict') {
            const noteEffectId = result.supportingNoteIntent?.logicalOperationId;
            const noteEffect = noteEffectId && db.prepare('SELECT state FROM operation_journal WHERE logical_operation_id = ? AND operation_kind = ?')
              .get(noteEffectId, 'notes.edit');
            const outcome = noteEffect?.state === 'pending'
              ? { schemaVersion: 1, status: 'unknown', reason: 'prior-note-publication-unverified' }
              : noteEffect?.state === 'applied'
                ? { schemaVersion: 1, status: 'unknown', reason: 'prior-note-outcome-unrecorded' }
                : { schemaVersion: 1, status: 'conflict', reason: 'superseded-by-clarification' };
            db.prepare('UPDATE open_loop_operations SET result_json = ? WHERE logical_operation_id = ? AND result_json = ?')
              .run(JSON.stringify({ ...result, supportingNoteOutcome: outcome }),
                predecessorId, prior.result_json);
          }
        }
      }
      const pendingFollowUp = followUpIntent(db, logicalOperationId, operationKind, changed?.loop);
      const noteTarget = supportingNoteTarget(db, operationKind, changed?.loop);
      const result = receipt(db, logicalOperationId, CHANGE_OPERATION, intentDigest, { schemaVersion: 1, disposition: stored.existing && !changed ? 'duplicate' : changed?.disposition ?? 'inserted', observation: stored.observation, loop: changed?.loop ?? null,
        ...(pendingFollowUp ? { followUpIntent: pendingFollowUp } : {}), ...(noteTarget ? { supportingNoteTarget: noteTarget } : {}),
        ...(intakeFence?.appointmentLinkReceipt ? { appointmentLinkReceipt: intakeFence.appointmentLinkReceipt } : {}) }, updatedAt);
      if (intakeFence?.reader && observation.topicId && observation.source.kind === 'email') {
        storeOutlookReader(db, observation, logicalOperationId, intakeFence.reader);
      }
      intakeFence?.assertCurrent();
      return result;
    });
  };
  service.replayLinkedAppointmentMail = (logicalOperationId, expected, assertCurrent) => inspect(db => {
    assertCurrent();
    const row = db.prepare("SELECT result_json FROM open_loop_operations WHERE logical_operation_id = ? AND operation_kind = ? AND state = 'applied'")
      .get(logicalOperationId, CHANGE_OPERATION);
    if (!row) return null;
    const { appointmentLinkReceipt, ...result } = JSON.parse(row.result_json);
    if (appointmentLinkReceipt?.owner !== expected.owner) return null;
    if (appointmentLinkReceipt.intent !== expected.intent) {
      fail('open-loop-intent-mismatch', 'This Outlook message has a different recorded appointment association.');
    }
    assertCurrent();
    return freeze(result);
  });
  function emailResumeIdentity(value) {
    if (value.schemaVersion !== 1) fail('invalid-request', 'Email Intake resume schema is unsupported.');
    const logicalOperationId = text(value.logicalOperationId, 'logicalOperationId', 100);
    const principalId = text(value.principalId, 'principalId');
    const intentDigest = digest({ schemaVersion: 1, kind: 'intake-email-resume.v1', principalId, selection: value.selection });
    return { logicalOperationId, intentDigest };
  }
  function assertResumeAuthority(guard, evidence) {
    if (typeof guard !== 'function') fail('unauthenticated', 'Current Intake resume authority is required.');
    const result = guard(evidence);
    if (result?.then) {
      void Promise.resolve(result).catch(() => {});
      fail('capability-unavailable', 'Intake authority must be checked synchronously at commit.');
    }
  }

  service.replayEmailIntakeResume = (input, assertCurrent) => {
    const value = closed(input, ['schemaVersion', 'logicalOperationId', 'principalId', 'selection']);
    const { logicalOperationId, intentDigest } = emailResumeIdentity(value);
    return inspect(db => {
      assertResumeAuthority(assertCurrent);
      return operation(db, logicalOperationId, CHANGE_OPERATION, intentDigest);
    });
  };

  service.commitEmailIntakeResume = (input, { assertCurrent, assertEvidenceCurrent } = {}) => {
    const value = closed(input, ['schemaVersion', 'logicalOperationId', 'principalId', 'selection', 'sourceReferenceId', 'observedAt']);
    const { logicalOperationId, intentDigest } = emailResumeIdentity(value);
    const sourceReferenceId = text(value.sourceReferenceId, 'sourceReferenceId');
    const updatedAt = now(value.observedAt);
    return mutate(null, db => {
      assertResumeAuthority(assertCurrent);
      const replay = operation(db, logicalOperationId, CHANGE_OPERATION, intentDigest);
      if (replay) return replay;
      const selected = inspectEmailIntakeResumeSelection(service, value.selection);
      if (selected.obligation.correlationId) fail('conflict', 'Assign and resume requires a source-local obligation.');
      const reference = service.getSourceReference(sourceReferenceId);
      if ((selected.requiredReferenceId && sourceReferenceId !== selected.requiredReferenceId) ||
        reference?.topicId !== selected.topicId || reference.sourceSystem !== 'obsidian'
        || reference.sourceKind !== 'note' || reference.observedRevision !== selected.retainedNoteRevision) {
        fail('conflict', 'The exact retained Note changed or is unavailable.');
      }
      const evidence = Object.freeze({
        topicId: selected.topicId, referenceId: sourceReferenceId, path: selected.notePath, revision: selected.retainedNoteRevision
      });
      assertResumeAuthority(assertEvidenceCurrent, evidence);
      const { classification: _classification, ...obligation } = selected.obligation;
      const planned = planCommitmentCapture({
        ...obligation, ...selected.source, schemaVersion: 1, logicalOperationId, topicId: selected.topicId,
        sourceReferenceId, sourcePath: selected.notePath, sourceReferenceVersion: selected.retainedNoteRevision,
        occurredAt: selected.observedAt, observedAt: updatedAt, historicalBaseline: false
      });
      const { loop } = planned;
      if (db.prepare('SELECT 1 FROM open_loops WHERE stable_subject_id = ?').get(loop.stableSubjectId)) {
        fail('conflict', 'Earlier work already owns this obligation.');
      }
      const stored = storeObservation(db, normalizeObservation(planned.observation));
      if (stored.existing) fail('conflict', 'Earlier evidence already owns this source outcome.');
      const changed = storeLoop(db, loop, 0, { [stored.observation.observationId]: 'origin' }, updatedAt);
      const outcome = {
        ...selected.source, schemaVersion: 1, outcomeId: selected.outcomeId, kind: 'obligation', status: 'applied',
        summary: changed.loop.title, loopId: changed.loop.loopId, recordedAt: updatedAt
      };
      recordAssignedIntakeOutcome(db, outcome, selected.topicId);
      assertResumeAuthority(assertEvidenceCurrent, evidence);
      assertResumeAuthority(assertCurrent);
      return receipt(db, logicalOperationId, CHANGE_OPERATION, intentDigest, {
        schemaVersion: 1, status: 'applied', topicId: selected.topicId, loopId: changed.loop.loopId, outcomeId: selected.outcomeId
      }, updatedAt);
    });
  };

  service.replayOpenLoopChange = input => {
    const value = closed(input, ['schemaVersion', 'logicalOperationId', 'operationKind', 'intent']);
    if (value.schemaVersion !== 1) fail('open-loop-intent-invalid');
    const logicalOperationId = text(value.logicalOperationId, 'logicalOperationId');
    const operationKind = text(value.operationKind, 'operationKind', 100);
    const intentDigest = digest({ schemaVersion: 1, logicalOperationId, operationKind, intent: canonical(value.intent) });
    return inspect(db => operation(db, logicalOperationId, CHANGE_OPERATION, intentDigest));
  };

  service.ingestOpenLoopObservation = input => {
    const value = closed(input, ['schemaVersion', 'logicalOperationId', 'observation']);
    if (value.schemaVersion !== 1) fail('open-loop-intent-invalid');
    const logicalOperationId = text(value.logicalOperationId, 'logicalOperationId');
    const observation = normalizeObservation(value.observation);
    const intent = { schemaVersion: 1, logicalOperationId, observation };
    const intentDigest = digest(intent);
    return mutate(null, db => {
      const replay = operation(db, logicalOperationId, OBSERVE_OPERATION, intentDigest);
      if (replay) return replay;
      const existingById = db.prepare('SELECT * FROM source_observations WHERE observation_id = ?').get(observation.observationId);
      const existingBySource = db.prepare('SELECT * FROM source_observations WHERE source_system = ? AND source_kind = ? AND external_source_id = ? AND source_version = ?').get(observation.source.system, observation.source.kind, observation.source.externalId, observation.source.version);
      const existing = existingById ?? existingBySource;
      if (existing && existing.observation_digest !== observation.digest) fail('open-loop-observation-conflict', 'An immutable source observation changed without a new source version.');
      if (existingById && existingBySource && existingById.observation_id !== existingBySource.observation_id) fail('open-loop-observation-conflict');
      if (observation.topicId && !db.prepare('SELECT 1 FROM topics WHERE topic_id = ?').get(observation.topicId)) fail('open-loop-topic-missing');
      const createdAt = now(observation.observedAt);
      if (!existing) db.prepare(`INSERT INTO source_observations (observation_id, source_system, source_kind, external_source_id, source_version, observation_type, occurred_at, observed_at, historical_baseline, topic_id, entity_refs_json, facts_json, observation_digest, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(observation.observationId, observation.source.system, observation.source.kind, observation.source.externalId, observation.source.version, observation.type, observation.occurredAt, observation.observedAt, observation.historicalBaseline ? 1 : 0, observation.topicId ?? null, JSON.stringify(observation.entityRefs), JSON.stringify(observation.facts), observation.digest, createdAt);
      const result = { schemaVersion: 1, disposition: existing ? 'duplicate' : 'inserted', observation: mapObservation(existing ?? db.prepare('SELECT * FROM source_observations WHERE observation_id = ?').get(observation.observationId)) };
      return receipt(db, logicalOperationId, OBSERVE_OPERATION, intentDigest, result, createdAt);
    });
  };

  service.reconcileOpenLoop = input => {
    const value = closed(input, ['schemaVersion', 'logicalOperationId', 'expectedRevision', 'loop', 'evidenceRoles', 'updatedAt']);
    if (value.schemaVersion !== 1 || !Number.isSafeInteger(value.expectedRevision) || value.expectedRevision < 0) fail('open-loop-intent-invalid');
    const logicalOperationId = text(value.logicalOperationId, 'logicalOperationId');
    const loop = normalizeLoop(value.loop);
    if (loop.revision !== value.expectedRevision + 1) fail('open-loop-revision-invalid', 'The next loop revision must be exactly one greater than expectedRevision.');
    const roles = value.evidenceRoles ?? {};
    if (!roles || typeof roles !== 'object' || Array.isArray(roles) || Object.keys(roles).some(id => !loop.evidenceObservationIds.includes(id)) || Object.values(roles).some(role => !evidenceRoles.has(role))) fail('open-loop-intent-invalid');
    const intent = { schemaVersion: 1, logicalOperationId, expectedRevision: value.expectedRevision, loop, evidenceRoles: canonical(roles) };
    const intentDigest = digest(intent);
    const updatedAt = now(value.updatedAt);
    return mutate(null, db => {
      const replay = operation(db, logicalOperationId, RECONCILE_OPERATION, intentDigest);
      if (replay) return replay;
      const changed = storeLoop(db, loop, value.expectedRevision, roles, updatedAt);
      const result = { schemaVersion: 1, disposition: changed.disposition, loop: changed.loop };
      return receipt(db, logicalOperationId, RECONCILE_OPERATION, intentDigest, result, updatedAt);
    });
  };

  service.organizeOpenLoop = input => {
    const { logicalOperationId, loopId, expectedRevision, actorId, organization, updatedAt } =
      closed(input, ['logicalOperationId', 'loopId', 'expectedRevision', 'actorId', 'organization', 'updatedAt']);
    const id = text(logicalOperationId, 'logicalOperationId');
    const cardId = text(loopId, 'loopId');
    const actor = text(actorId, 'actorId');
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) fail('open-loop-intent-invalid', 'The reviewed open loop revision is required.');
    const request = closed(organization, organizationFields);
    const intentDigest = digest({ schemaVersion: 1, operationKind: 'open-loop.organize.v1', cardId, expectedRevision, actor, request });
    const at = now(updatedAt);
    return mutate(null, db => {
      const replay = operation(db, id, RECONCILE_OPERATION, intentDigest);
      if (replay) return freeze({ ...replay, disposition: 'duplicate' });
      const loop = mapLoop(db, db.prepare('SELECT * FROM open_loops WHERE loop_id = ?').get(cardId));
      if (!loop) fail('not-found', 'The exact open loop is unavailable.');
      if (loop.revision !== expectedRevision) fail('open-loop-stale-revision', 'The open loop changed. Refresh before organizing it.');
      if (hasBillActionBinding(db, cardId) && (!['plan', 'set-priority'].includes(request.action) || request.dependencies !== undefined)) {
        fail('open-loop-intent-invalid', 'Use Workboard to change this action. Planner can only set time or priority.');
      }
      if (request.action === 'reopen' && !terminalCardStates.has(loop.state)) {
        fail('open-loop-intent-invalid', 'Only resolved or cancelled open loops can be reopened.');
      }
      let next;
      try { next = planOrganizationChange(loop, { schemaVersion: 1, ...request, updatedAt: at }); }
      catch (error) { fail('open-loop-intent-invalid', error.message); }
      const changed = storeLoop(db, next, expectedRevision, {}, at);
      return receipt(db, id, RECONCILE_OPERATION, intentDigest, { schemaVersion: 1, ...changed }, at);
    });
  };

  function prepareOrganizationBatch({ selection, organization }, authority) {
    if (typeof authority?.assertCurrent !== 'function') fail('unauthenticated', 'Current signed organization authority is required.');
    const { expectedTopicRevision } = authority;
    if (!Number.isSafeInteger(expectedTopicRevision) || expectedTopicRevision < 0) fail('invalid-request', 'The reviewed Topic revision is required.');
    const scope = { topicId: text(authority.topicId, 'topicId'), referenceId: text(authority.referenceId, 'referenceId'),
      sessionId: text(authority.sessionId, 'sessionId'), principalId: text(authority.principalId, 'principalId'), expectedTopicRevision };
    if (!Array.isArray(selection) || selection.length === 0 || selection.length > 20) {
      fail('invalid-request', 'Select between one and twenty cards to organize.');
    }
    const selected = Array.from(selection, item => {
      const { loopId, expectedRevision } = closed(item, ['loopId', 'expectedRevision']);
      if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) fail('invalid-request', 'Each card needs its reviewed revision.');
      return { loopId: text(loopId, 'loopId'), expectedRevision };
    });
    if (new Set(selected.map(item => item.loopId)).size !== selected.length) fail('invalid-request', 'Select each card only once.');
    const request = closed(organization, ['action', 'importance', 'plannedAt', 'reviewAt']);
    for (const [action, field] of [['plan', 'plannedAt'], ['set-priority', 'importance'], ['review-later', 'reviewAt']]) {
      if ((request.action === action) !== (request[field] !== undefined)) fail('invalid-request', 'Supply the requested action value only.');
    }
    const time = request.plannedAt ?? request.reviewAt;
    if (time !== undefined && (typeof time !== 'string' ||
        !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{3})?)?(?:Z|[+-]\d{2}:\d{2})$/u.test(time) ||
        !Number.isFinite(Date.parse(time)) || !new Date(`${time.slice(0, 10)}T00:00:00Z`).toISOString().startsWith(time.slice(0, 10)))) {
      fail('invalid-request', 'Use a valid date and time with an explicit UTC offset.');
    }
    const intentDigest = digest({ operationKind: ORGANIZE_BATCH_OPERATION, scope, selected, request });
    return { scope, selected, request, intentDigest };
  }

  function prepareOrganizationBatchItem(db, item, batch, at) {
    const { loopId, expectedRevision } = item;
    const loop = mapLoop(db, db.prepare(`SELECT * FROM open_loops inventory WHERE loop_id = ? AND topic_id = ? AND ${conversationCardPredicate}`)
      .get(loopId, batch.scope.topicId, batch.scope.referenceId, batch.scope.sessionId));
    if (!loop) return { loopId, status: 'unavailable' };
    const origins = db.prepare(`SELECT o.facts_json FROM open_loop_evidence e JOIN source_observations o ON o.observation_id = e.observation_id
      WHERE e.loop_id = ? AND o.source_system = 'command-center' AND o.source_kind = 'attention-plan'`).all(loopId);
    const origin = origins.length === 1 ? JSON.parse(origins[0].facts_json) : undefined;
    if (loop.revision !== expectedRevision) return { loopId, status: 'conflict' };
    const bound = hasBillActionBinding(db, loopId);
    if (bound && !['plan', 'set-priority'].includes(batch.request.action)) return { loopId, status: 'unsupported-action' };
    if ((batch.request.action === 'reopen') !== terminalCardStates.has(loop.state)) {
      return { loopId, status: 'unsupported-action' };
    }
    let next;
    try { next = planOrganizationChange(loop, { schemaVersion: 1, ...batch.request, updatedAt: at }); }
    catch (error) {
      if (!(error instanceof TypeError)) throw error;
      return { loopId, status: 'unsupported-action' };
    }
    const shared = !origin && !bound && !['review-later', 'complete', 'drop'].includes(batch.request.action) &&
      sharedMessageSource(loop, loop.evidenceObservationIds.map(id => mapObservation(db.prepare('SELECT * FROM source_observations WHERE observation_id = ?').get(id))));
    const reminderEffect = bound || shared ? 'unchanged' : !origin ? 'reconcile' : origin.plannedReminder?.channel === 'main-session' &&
      !terminalCardStates.has(loop.state) && terminalCardStates.has(next.state) ? 'stop' : 'unchanged';
    return { loopId, status: 'ready', loop, next, reminderEffect };
  }

  service.previewAttentionOrganization = (input, authority, { clock = Date.now } = {}) => {
    const batch = prepareOrganizationBatch(closed(input, ['selection', 'organization']), authority);
    if (authority.assertCurrent()?.then) fail('unauthenticated', 'Organization authority must be synchronous.');
    const at = new Date(clock()).toISOString();
    return inspect(db => {
      assertAttentionConversationBinding(db, batch.scope);
      const items = batch.selected.map(item => {
        const { loop, next, ...row } = prepareOrganizationBatchItem(db, item, batch, at);
        if (!next) return row;
        return { ...row, title: loop.title, expectedRevision: loop.revision, currentState: loop.state, nextState: next.state };
      });
      return freeze({ schemaVersion: 1, selection: batch.selected, organization: { ...batch.request },
        expectedTopicRevision: batch.scope.expectedTopicRevision, items,
        ...(items.every(item => item.status === 'ready') ? { previewDigest: `sha256:${batch.intentDigest}` } : {}) });
    });
  };

  service.confirmAttentionOrganization = (input, authority, { clock = Date.now } = {}) => {
    const { logicalOperationId, previewDigest, ...review } = closed(input, ['logicalOperationId', 'previewDigest', 'selection', 'organization']);
    const id = text(logicalOperationId, 'logicalOperationId');
    const batch = prepareOrganizationBatch(review, authority);
    if (previewDigest !== `sha256:${batch.intentDigest}`) fail('conflict', 'The batch differs from the reviewed organization actions.');
    const at = new Date(clock()).toISOString();
    return mutate(null, db => {
      if (authority.assertCurrent()?.then) fail('unauthenticated', 'Organization authority must be synchronous.');
      assertAttentionConversationBinding(db, batch.scope);
      const replay = operation(db, id, CHANGE_OPERATION, batch.intentDigest);
      if (replay) return replay;
      const items = batch.selected.map(item => {
        const { next, loop: _loop, ...row } = prepareOrganizationBatchItem(db, item, batch, at);
        if (!next) return row;
        let saved;
        try { saved = storeLoop(db, next, item.expectedRevision, {}, at); }
        catch (error) {
          if (!['open-loop-clarification-pending', 'open-loop-follow-up-pending'].includes(error?.code)) throw error;
          return { loopId: item.loopId, status: 'blocked', reason: error.code };
        }
        return { loopId: item.loopId, status: 'applied', loop: saved.loop };
      });
      const result = receipt(db, id, CHANGE_OPERATION, batch.intentDigest, { schemaVersion: 1, confirmedAt: at, items }, at);
      if (authority.assertCurrent()?.then) fail('unauthenticated', 'Organization authority must be synchronous.');
      return result;
    });
  };

  service.getOpenLoopObservation = observationId => inspect(db => mapObservation(db.prepare('SELECT * FROM source_observations WHERE observation_id = ?').get(text(observationId, 'observationId'))));
  service.listOpenLoopObservations = () => inspect(db => db.prepare('SELECT * FROM source_observations ORDER BY observed_at, observation_id').all().map(mapObservation));
  service.listEntityCorrections = targetObservationId => inspect(db => {
    const rows = db.prepare("SELECT * FROM source_observations WHERE source_system = 'command-center' AND source_kind = 'entity-correction' AND json_extract(facts_json, '$.targetObservationId') = ? ORDER BY occurred_at, observation_id LIMIT 101").all(text(targetObservationId, 'targetObservationId'));
    if (rows.length > 100) fail('entity-correction-limit', 'The correction history exceeds the bounded review limit.');
    return rows.map(mapObservation);
  });
  service.getOpenLoop = loopId => inspect(db => mapLoop(db, db.prepare('SELECT * FROM open_loops WHERE loop_id = ?').get(text(loopId, 'loopId'))));
  service.previewOpenLoopSupportingNoteTarget = loopId => inspect(db => {
    const loop = mapLoop(db, db.prepare('SELECT * FROM open_loops WHERE loop_id = ?').get(text(loopId, 'loopId')));
    return loop ? supportingNoteTarget(db, 'payment-status', loop) ?? freeze({ schemaVersion: 1, status: 'none' }) : null;
  });
  // The decision owner commits this receipt with its loop revision. Enumerating
  // those receipts after a restart identifies decisions whose follow-up needs
  // inspection without accepting a stale earlier decision.
  service.listOpenLoopUserActionReceiptsPage = (input = {}) => {
    const value = closed(input, ['cursor', 'limit']);
    const limit = value.limit ?? 50;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) fail('open-loop-intent-invalid');
    const cursor = value.cursor === undefined ? '' : text(value.cursor, 'cursor');
    return inspect(db => {
      const rows = db.prepare(`SELECT op.logical_operation_id, op.result_json, l.revision AS current_revision,
          json_extract(l.attention_json, '$.priorUserActionOperationId') = op.logical_operation_id
            AND json_type(l.attention_json, '$.pendingClarificationId') = 'text' AS recoverable
        FROM open_loop_operations op
        JOIN source_observations o ON o.source_system = 'command-center'
          AND o.source_kind IN ('user-decision', 'processor-interpretation') AND o.external_source_id = op.logical_operation_id
          AND o.observation_id = json_extract(op.result_json, '$.observation.observationId')
        LEFT JOIN open_loops l ON l.loop_id = json_extract(op.result_json, '$.loop.loopId')
        WHERE op.operation_kind = ? AND op.state = 'applied' AND op.logical_operation_id > ?
        ORDER BY op.logical_operation_id LIMIT ?`).all(CHANGE_OPERATION, cursor, limit + 1);
      const hasMore = rows.length > limit;
      const actions = rows.slice(0, limit).map(row => {
        let result;
        try { result = JSON.parse(row.result_json); } catch { fail('open-loop-receipt-invalid'); }
        if (!result?.loop?.loopId || !Number.isSafeInteger(result.loop.revision)) fail('open-loop-receipt-invalid');
        return { logicalOperationId: row.logical_operation_id, loop: result.loop,
          current: row.current_revision === result.loop.revision, recoverable: row.recoverable === 1 };
      });
      return freeze({ schemaVersion: 1, actions, hasMore, nextCursor: hasMore ? actions.at(-1).logicalOperationId : null });
    });
  };
  service.getOpenLoopUserActionReceipt = logicalOperationId => inspect(db => {
    const row = db.prepare(`SELECT op.result_json, l.revision AS current_revision,
        json_extract(l.attention_json, '$.priorUserActionOperationId') = op.logical_operation_id
          AND json_type(l.attention_json, '$.pendingClarificationId') = 'text' AS recoverable
      FROM open_loop_operations op
      JOIN source_observations o ON o.source_system = 'command-center'
        AND o.source_kind IN ('user-decision', 'processor-interpretation') AND o.external_source_id = op.logical_operation_id
        AND o.observation_id = json_extract(op.result_json, '$.observation.observationId')
      LEFT JOIN open_loops l ON l.loop_id = json_extract(op.result_json, '$.loop.loopId')
      WHERE op.logical_operation_id = ? AND op.operation_kind = ? AND op.state = 'applied'`).get(text(logicalOperationId, 'logicalOperationId'), CHANGE_OPERATION);
    if (!row) return null;
    let result;
    try { result = JSON.parse(row.result_json); } catch { fail('open-loop-receipt-invalid'); }
    if (!result?.loop?.loopId || !Number.isSafeInteger(result.loop.revision) || !result.observation?.facts?.actorId) fail('open-loop-receipt-invalid');
    return freeze({ schemaVersion: 1, logicalOperationId, loop: result.loop,
      ...(result.followUpIntent ? { followUpIntent: result.followUpIntent } : {}),
      ...(result.supportingNoteTarget ? { supportingNoteTarget: result.supportingNoteTarget } : {}),
      actorId: result.observation.facts.actorId, current: row.current_revision === result.loop.revision,
      recoverable: row.recoverable === 1 });
  });
  service.getCurrentOpenLoopUserActionReceipt = loopId => inspect(db => {
    const row = db.prepare(`SELECT op.logical_operation_id, op.result_json
      FROM open_loops l
      JOIN open_loop_operations op ON op.operation_kind = ? AND op.state = 'applied'
        AND json_extract(op.result_json, '$.loop.loopId') = l.loop_id
        AND json_extract(op.result_json, '$.loop.revision') = l.revision
      JOIN source_observations o ON o.source_system = 'command-center'
        AND o.source_kind IN ('user-decision', 'processor-interpretation') AND o.external_source_id = op.logical_operation_id
        AND o.observation_id = json_extract(op.result_json, '$.observation.observationId')
      WHERE l.loop_id = ? ORDER BY op.created_at DESC, op.logical_operation_id DESC LIMIT 1`).get(CHANGE_OPERATION, text(loopId, 'loopId'));
    if (!row) return null;
    let result;
    try { result = JSON.parse(row.result_json); } catch { fail('open-loop-receipt-invalid'); }
    if (!result?.loop?.loopId || !Number.isSafeInteger(result.loop.revision)) fail('open-loop-receipt-invalid');
    return freeze({ schemaVersion: 1, logicalOperationId: row.logical_operation_id, loop: result.loop,
      ...(result.followUpIntent ? { followUpIntent: result.followUpIntent } : {}),
      ...(result.supportingNoteTarget ? { supportingNoteTarget: result.supportingNoteTarget } : {}) });
  });
  service.getOpenLoopSupportingNoteIntent = decisionOperationId => inspect(db => {
    const row = db.prepare(`SELECT op.result_json, l.revision AS current_revision
      FROM open_loop_operations op
      JOIN source_observations o ON o.source_system = 'command-center'
        AND o.source_kind IN ('user-decision', 'processor-interpretation') AND o.external_source_id = op.logical_operation_id
        AND o.observation_id = json_extract(op.result_json, '$.observation.observationId')
      LEFT JOIN open_loops l ON l.loop_id = json_extract(op.result_json, '$.loop.loopId')
      WHERE op.logical_operation_id = ? AND op.operation_kind = ? AND op.state = 'applied'`).get(text(decisionOperationId, 'decisionOperationId'), CHANGE_OPERATION);
    if (!row) return null;
    let result;
    try { result = JSON.parse(row.result_json); } catch { fail('open-loop-receipt-invalid'); }
    if (!result?.loop?.loopId || !Number.isSafeInteger(result.loop.revision)) fail('open-loop-receipt-invalid');
    if (result.supportingNoteIntent) {
      const intent = result.supportingNoteIntent;
      if (intent.logicalOperationId !== supportingNoteOperationId(decisionOperationId)
        || JSON.stringify(canonical(intent.target)) !== JSON.stringify(canonical(result.supportingNoteTarget?.target))
        || !/^sha256:[a-f0-9]{64}$/u.test(intent.textDigest)
        || (typeof intent.text === 'string'
          ? `sha256:${createHash('sha256').update(intent.text).digest('hex')}` !== intent.textDigest
          : result.supportingNoteOutcome?.status !== 'completed')) fail('open-loop-receipt-invalid');
    }
    return freeze({ schemaVersion: 1, loopId: result.loop.loopId, loopRevision: result.loop.revision,
      current: row.current_revision === result.loop.revision,
      target: result.supportingNoteTarget ?? { schemaVersion: 1, status: 'none' },
      observation: result.observation,
      ...(result.supportingNoteOutcome ? { outcome: result.supportingNoteOutcome } : {}),
      ...(result.supportingNoteIntent ? { intent: result.supportingNoteIntent } : {}) });
  });
  service.prepareOpenLoopSupportingNoteIntent = input => {
    const value = closed(input, ['schemaVersion', 'decisionOperationId', 'expectedLoopRevision', 'target', 'text']);
    if (value.schemaVersion !== 1 || !Number.isSafeInteger(value.expectedLoopRevision) || value.expectedLoopRevision < 1
      || typeof value.text !== 'string' || !value.text.trim()) fail('open-loop-note-intent-invalid');
    const decisionOperationId = text(value.decisionOperationId, 'decisionOperationId');
    return mutate(null, db => {
      const row = db.prepare(`SELECT result_json FROM open_loop_operations
        WHERE logical_operation_id = ? AND operation_kind = ? AND state = 'applied'`).get(decisionOperationId, CHANGE_OPERATION);
      if (!row) fail('open-loop-decision-missing');
      let result;
      try { result = JSON.parse(row.result_json); } catch { fail('open-loop-receipt-invalid'); }
      if (!result?.observation?.facts?.actorId || result.observation.source?.externalId !== decisionOperationId
        || result.loop?.revision !== value.expectedLoopRevision || result.supportingNoteTarget?.status !== 'ready'
        || JSON.stringify(canonical(result.supportingNoteTarget.target)) !== JSON.stringify(canonical(value.target))) {
        fail('open-loop-note-intent-mismatch');
      }
      const current = db.prepare('SELECT revision FROM open_loops WHERE loop_id = ?').get(result.loop.loopId);
      if (current?.revision !== value.expectedLoopRevision) fail('open-loop-stale-revision');
      const prepared = { schemaVersion: 1, logicalOperationId: supportingNoteOperationId(decisionOperationId),
        target: result.supportingNoteTarget.target, text: value.text,
        textDigest: `sha256:${createHash('sha256').update(value.text).digest('hex')}` };
      if (result.supportingNoteIntent) {
        if (JSON.stringify(canonical(result.supportingNoteIntent)) !== JSON.stringify(canonical(prepared))) fail('open-loop-note-intent-mismatch');
        return freeze(result.supportingNoteIntent);
      }
      const updated = db.prepare('UPDATE open_loop_operations SET result_json = ? WHERE logical_operation_id = ? AND result_json = ?')
        .run(JSON.stringify({ ...result, supportingNoteIntent: prepared }), decisionOperationId, row.result_json);
      if (updated.changes !== 1) fail('open-loop-note-intent-conflict');
      return freeze(prepared);
    });
  };
  service.recordOpenLoopSupportingNoteOutcome = input => {
    const value = closed(input, ['schemaVersion', 'decisionOperationId', 'expectedLoopRevision', 'status', 'reason', 'observedRevision']);
    if (value.schemaVersion !== 1 || !Number.isSafeInteger(value.expectedLoopRevision)
      || !['completed', 'conflict', 'unknown', 'unavailable'].includes(value.status)
      || value.reason !== undefined && (typeof value.reason !== 'string' || !/^[a-z0-9-]{1,80}$/u.test(value.reason))) {
      fail('open-loop-note-outcome-invalid');
    }
    const decisionOperationId = text(value.decisionOperationId, 'decisionOperationId');
    return mutate(null, db => {
      const row = db.prepare(`SELECT result_json FROM open_loop_operations
        WHERE logical_operation_id = ? AND operation_kind = ? AND state = 'applied'`).get(decisionOperationId, CHANGE_OPERATION);
      if (!row) fail('open-loop-decision-missing');
      let result;
      try { result = JSON.parse(row.result_json); } catch { fail('open-loop-receipt-invalid'); }
      if (result.loop?.revision !== value.expectedLoopRevision || result.supportingNoteTarget?.status !== 'ready') fail('open-loop-note-outcome-invalid');
      const current = db.prepare('SELECT revision FROM open_loops WHERE loop_id = ?').get(result.loop.loopId);
      if (current?.revision !== value.expectedLoopRevision) fail('open-loop-stale-revision');
      if (value.status === 'completed' && !result.supportingNoteIntent) fail('open-loop-note-outcome-invalid');
      if (value.status === 'completed') {
        const effect = db.prepare('SELECT operation_kind, state, observed_revision FROM operation_journal WHERE logical_operation_id = ?')
          .get(result.supportingNoteIntent.logicalOperationId);
        if (effect?.operation_kind !== 'notes.edit' || effect.state !== 'applied'
          || !effect.observed_revision || effect.observed_revision !== value.observedRevision) fail('open-loop-note-outcome-invalid');
      }
      const outcome = { schemaVersion: 1, status: value.status,
        ...(value.reason ? { reason: value.reason } : {}),
        ...(value.observedRevision ? { observedRevision: text(value.observedRevision, 'observedRevision', 300) } : {}) };
      if (result.supportingNoteOutcome?.status === 'completed') {
        if (JSON.stringify(canonical(result.supportingNoteOutcome)) !== JSON.stringify(canonical(outcome))) fail('open-loop-note-outcome-conflict');
        return freeze(result.supportingNoteOutcome);
      }
      if (JSON.stringify(canonical(result.supportingNoteOutcome)) === JSON.stringify(canonical(outcome))) return freeze(outcome);
      const retainedIntent = value.status === 'completed'
        ? { ...result.supportingNoteIntent, text: undefined }
        : result.supportingNoteIntent;
      const updated = db.prepare('UPDATE open_loop_operations SET result_json = ? WHERE logical_operation_id = ? AND result_json = ?')
        .run(JSON.stringify({ ...result, supportingNoteIntent: retainedIntent, supportingNoteOutcome: outcome }), decisionOperationId, row.result_json);
      if (updated.changes !== 1) fail('open-loop-note-outcome-conflict');
      return freeze(outcome);
    });
  };
  service.findOpenLoopBySubject = (kind, stableSubjectId) => inspect(db => mapLoop(db, db.prepare('SELECT * FROM open_loops WHERE loop_kind = ? AND stable_subject_id = ?').get(text(kind, 'kind', 80), text(stableSubjectId, 'stableSubjectId', 500))));
  service.inspectAttentionPlanStep = (planId, stepId, binding) => inspect(db => mapLoop(db, planRevisionTarget(db, planId, stepId, binding).card));
  service.readPreservedAttentionPlanSteps = (draft, binding) => {
    if (typeof draft?.planId !== 'string' || !Array.isArray(draft.steps) || draft.steps.length > maxSteps) return new Set();
    const planId = draft.planId.trim();
    return inspect(db => new Set(draft.steps.flatMap(step => {
      const stepId = typeof step?.stepId === 'string' ? step.stepId.trim() : '';
      return stepId && planRevisionTarget(db, planId, stepId, binding).card ? [stepId] : [];
    })));
  };
  service.findCommitmentLoopsByLegacyObligation = (topicId, obligationId) => inspect(db => {
    const rows = db.prepare(`SELECT DISTINCT l.* FROM source_observations o
      JOIN open_loop_evidence e ON e.observation_id = o.observation_id
      JOIN open_loops l ON l.loop_id = e.loop_id
      WHERE l.loop_kind = 'general' AND l.topic_id = ? AND o.source_system = 'command-center-capture'
        AND json_extract(o.facts_json, '$.obligationId') = ?
      ORDER BY l.loop_id LIMIT 3`).all(text(topicId, 'topicId'), text(obligationId, 'obligationId'));
    return rows.map(row => mapLoop(db, row));
  });
  service.findOpenLoopsBySource = (system, kind, externalId, limit = 2) => {
    const boundedLimit = Number(limit);
    if (!Number.isSafeInteger(boundedLimit) || boundedLimit < 1 || boundedLimit > 10) fail('open-loop-intent-invalid');
    return inspect(db => db.prepare(`SELECT DISTINCT l.* FROM source_observations o
      JOIN open_loop_evidence e ON e.observation_id = o.observation_id
      JOIN open_loops l ON l.loop_id = e.loop_id
      WHERE o.source_system = ? AND o.source_kind = ? AND o.external_source_id = ?
      ORDER BY l.loop_id LIMIT ?`).all(text(system, 'source.system', 80), text(kind, 'source.kind', 80), text(externalId, 'source.externalId', 500), boundedLimit).map(row => mapLoop(db, row)));
  };
  service.listOpenLoops = () => inspect(db => db.prepare(`SELECT ${inventoryFields} FROM open_loops inventory ORDER BY updated_at, loop_id`).all().map(row => mapLoop(db, row)));
  service.listAttentionPlansPage = ({ offset, limit, planId }, { topicId, referenceId, sessionId }) => inspect(db => {
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > maxSteps) {
      fail('invalid-request', 'Plan inventory requires a bounded page.');
    }
    const rows = db.prepare(`SELECT json_extract(o.facts_json, '$.planId') AS planId,
        COUNT(*) AS cardCount, SUM(l.state NOT IN ('resolved', 'cancelled')) AS unfinishedCount
      FROM open_loops l JOIN open_loop_evidence e ON e.loop_id = l.loop_id
      JOIN source_observations o ON o.observation_id = e.observation_id
      WHERE l.topic_id = ? AND o.topic_id = l.topic_id
        AND o.source_system = 'command-center' AND o.source_kind = 'attention-plan'
        AND l.stable_subject_id = 'attention-plan:' || o.external_source_id
        AND json_extract(o.facts_json, '$.referenceId') = ? AND json_extract(o.facts_json, '$.sessionId') = ?
        AND json_type(o.facts_json, '$.planId') = 'text'
        AND (? IS NULL OR json_extract(o.facts_json, '$.planId') = ?)
      GROUP BY planId ORDER BY planId LIMIT ? OFFSET ?`)
      .all(topicId, referenceId, sessionId, planId ?? null, planId ?? null, limit + 1, offset);
    const plans = rows.slice(0, limit).map(({ planId, cardCount, unfinishedCount }) => ({ planId, cardCount, unfinishedCount }));
    return freeze({ plans, nextOffset: rows.length > limit ? offset + limit : null });
  });
  service.listPendingOpenLoopClarificationsPage = ({ cursor, limit = 10 } = {}) => {
    if (cursor !== undefined && (typeof cursor !== 'string' || !cursor.trim())
      || !Number.isSafeInteger(limit) || limit < 1 || limit > 20) fail('open-loop-intent-invalid');
    return inspect(db => {
      const rows = db.prepare(`SELECT loop_id, revision, json_extract(attention_json, '$.pendingClarificationId') AS clarification_id
        FROM open_loops WHERE json_type(attention_json, '$.pendingClarificationId') = 'text'
          AND (? IS NULL OR loop_id > ?) ORDER BY loop_id LIMIT ?`).all(cursor ?? null, cursor ?? null, limit + 1);
      const items = rows.slice(0, limit).map(row => freeze({ loopId: row.loop_id, expectedRevision: row.revision,
        clarificationObservationId: row.clarification_id }));
      return freeze({ schemaVersion: 1, items, hasMore: rows.length > limit,
        nextCursor: rows.length > limit ? items.at(-1).loopId : null });
    });
  };
  service.listOpenLoopsPage = ({ offset = 0, limit = 50, cursor, filters = {}, conversation } = {}) => {
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100 || cursor !== undefined && (typeof cursor !== 'string' || cursor.trim() === '')) fail('open-loop-intent-invalid');
    const { topicId, state, sourceKind, dueFrom, dueBefore } = normalizeLoopInventoryFilters(filters);
    const predicates = [];
    const bindings = [];
    for (const [clause, value] of [
      ['topic_id = ?', topicId],
      ['state = ?', state],
      ['EXISTS (SELECT 1 FROM open_loop_evidence e JOIN source_observations o USING (observation_id) WHERE e.loop_id = inventory.loop_id AND o.source_kind = ?)', sourceKind],
      ["unixepoch(due_at, 'subsec') >= unixepoch(?, 'subsec')", dueFrom],
      ["unixepoch(due_at, 'subsec') < unixepoch(?, 'subsec')", dueBefore]
    ]) {
      if (value === undefined) continue;
      predicates.push(clause);
      bindings.push(value);
    }
    if (conversation) {
      if (!topicId || topicId !== conversation.topicId) fail('open-loop-intent-invalid', 'Conversation inventory requires its exact Topic.');
      predicates.push(conversationCardPredicate);
      bindings.push(text(conversation.referenceId, 'referenceId'), text(conversation.sessionId, 'sessionId'));
    }
    const where = clauses => clauses.length ? ` WHERE ${clauses.join(' AND ')}` : '';
    return inspect(db => {
      const total = db.prepare(`SELECT COUNT(*) AS total FROM open_loops inventory${where(predicates)}`).get(...bindings).total;
      const rows = cursor === undefined
        ? db.prepare(`SELECT ${inventoryFields} FROM open_loops inventory${where(predicates)} ORDER BY loop_id LIMIT ? OFFSET ?`).all(...bindings, limit + 1, offset)
        : db.prepare(`SELECT ${inventoryFields} FROM open_loops inventory${where([...predicates, 'loop_id > ?'])} ORDER BY loop_id LIMIT ?`).all(...bindings, cursor, limit + 1);
      const hasMore = rows.length > limit;
      const loops = rows.slice(0, limit).map(row => mapLoop(db, row));
      return freeze({ schemaVersion: 1, loops, total, offset, nextOffset: hasMore ? offset + loops.length : null, nextCursor: hasMore ? loops.at(-1).loopId : null, hasMore });
    });
  };
  service.getQuietAttentionInbox = options => projectQuietInbox(service.listOpenLoops(), options);
}

export { OBSERVE_OPERATION, RECONCILE_OPERATION };
