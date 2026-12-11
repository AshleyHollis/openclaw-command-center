import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { digest } from '../attention/contracts.mjs';
import { assertEntityReviewPlan, entityReviewAnswerCandidate, entityReviewSubject, entityReviewTopologyMatches, normalizeEntityAllocationIntent, normalizeEntityReviewIntent } from '../sources/entity-review-contract.mjs';
import { entityReviewSlotKey } from '../sources/entity-review-slots.mjs';
import { appendEntityAllocationEffect } from './entity-allocation-effect.mjs';

const kinds = Object.freeze({ 'request-review': 'entity.review-request.v1', 'answer-review': 'entity.review-answer.v1',
  'answer-allocation': 'entity.allocation-answer.v1' });
export const isEntityReviewOperation = kind => Object.values(kinds).includes(kind);

function reviewFromRow(row) {
  return row ? {
    requestId: row.request_id, revision: row.revision, subjectKey: row.subject_key, operatorId: row.operator_id,
    plan: JSON.parse(row.plan_json), state: row.state, recordedAt: row.recorded_at
  } : null;
}

export function installEntityReviewMetadata(service, { inspect, mutate, ErrorType, commitEmailSender }) {
  const fail = (code, message) => { throw new ErrorType(code, message); };
  const get = (db, id) => reviewFromRow(db.prepare(`SELECT * FROM entity_review_request_revisions WHERE request_id = ?
    ORDER BY revision DESC LIMIT 1`).get(id));
  const topology = (db, entityId) => db.prepare(`SELECT merge.merge_id AS mergeId, merge.revision AS mergeRevision,
    merge.survivor_entity_id AS survivorEntityId, merge.absorbed_entity_id AS absorbedEntityId, merge.active,
    (SELECT COUNT(*) FROM entity_merge_revisions WHERE survivor_entity_id = ? OR absorbed_entity_id = ?) AS topologyRevision
    FROM entity_merge_revisions AS merge WHERE merge.survivor_entity_id = ? OR merge.absorbed_entity_id = ?
    ORDER BY merge.rowid DESC LIMIT 1`).get(entityId, entityId, entityId, entityId) ?? null;
  function command(input, runtime) {
    const { principalId, assertCurrent } = runtime ?? {};
    if (typeof principalId !== 'string' || !principalId.trim() || principalId.length > 300 || typeof assertCurrent !== 'function') {
      fail('unauthenticated', 'A current Entity review operator is required.');
    }
    const intent = input?.action === 'answer-allocation' ? normalizeEntityAllocationIntent(input) : normalizeEntityReviewIntent(input);
    return { intent, principalId, operationKind: kinds[intent.action], intentDigest: digest([principalId, intent]) };
  }
  function guard(runtime) {
    if (runtime.assertCurrent()?.then) fail('unauthenticated', 'The Entity review commit fence must be synchronous.');
  }
  function replay(db, request) {
    const row = db.prepare('SELECT operation_kind, intent_digest, result_identity, state FROM operation_journal WHERE logical_operation_id = ?')
      .get(request.intent.logicalOperationId);
    if (!row) return null;
    if (row.operation_kind !== request.operationKind || row.intent_digest !== request.intentDigest || row.state !== 'applied') {
      fail('conflict', 'This Entity review operation belongs to a different intent.');
    }
    return JSON.parse(row.result_identity);
  }
  function saveReceipt(db, request, result, at) {
    db.prepare(`INSERT INTO operation_journal (logical_operation_id, transport_request_id, intent_digest, operation_kind, state,
      result_status, result_identity, created_at, updated_at) VALUES (?, ?, ?, ?, 'applied', 'applied', ?, ?, ?)`)
      .run(request.intent.logicalOperationId, request.intent.logicalOperationId, request.intentDigest, request.operationKind, JSON.stringify(result), at, at);
    return result;
  }
  function append(db, value) {
    db.prepare(`INSERT INTO entity_review_request_revisions (request_id, revision, subject_key, operator_id,
      plan_digest, plan_json, state, recorded_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(value.requestId, value.revision, value.subjectKey, value.operatorId, value.plan.planDigest, JSON.stringify(value.plan), value.state, value.recordedAt);
  }
  function ensureEntities(db, { action, survivor, absorbed, candidate }) {
    if (action === 'preview-email-sender') {
      if (candidate && db.prepare('SELECT revision FROM entities WHERE entity_id = ?').get(candidate.entityId)?.revision !== candidate.entityRevision) {
        fail('conflict', 'The selected sender changed after review.');
      }
      return;
    }
    const current = db.prepare('SELECT kind, revision FROM entities WHERE entity_id = ?');
    const left = current.get(survivor.entityId);
    const right = current.get(absorbed.entityId);
    if (!left || !right || left.kind !== right.kind || left.revision !== survivor.entityRevision || right.revision !== absorbed.entityRevision) {
      fail('conflict', 'The Entity pair changed after review.');
    }
  }
  function ensureTopology(db, selection) {
    const members = selection.action === 'preview-email-sender' ? [selection.candidate].filter(Boolean) : [selection.survivor, selection.absorbed];
    for (const member of members) {
      const current = topology(db, member.entityId);
      if (!entityReviewTopologyMatches(selection, member, current)) {
        fail('conflict', 'The Entity topology changed after review.');
      }
    }
  }
  const nextTime = previous => new Date(Math.max(Date.now(), previous ? Date.parse(previous.recordedAt) + 1 : 0)).toISOString();

  service.getEntityReviewRequest = id => inspect(db => get(db, id));
  service.getEntityTopology = entityId => inspect(db => topology(db, entityId));
  service.getApprovedEntityMergePlan = mergeId => inspect(db => {
    const row = db.prepare(`SELECT reviewed.plan_json FROM entity_merge_revisions AS merge
      JOIN entity_review_request_revisions AS reviewed ON reviewed.request_id = merge.request_id
        AND reviewed.revision = merge.request_revision + 1 AND reviewed.state = 'approved'
      WHERE merge.merge_id = ? AND merge.revision = 1 AND merge.active = 1`).get(mergeId);
    return row ? JSON.parse(row.plan_json) : null;
  });
  service.isEntitySlotUnresolved = ({ kind, id, role, revision }) => inspect(db => Boolean(db.prepare(`
    SELECT 1 FROM entity_separation_allocations WHERE target_kind = ? AND target_id = ? AND target_role = ? AND target_revision = ?
  `).get(kind, id, role, revision)));
  service.getEntityCatalogPlacement = ({ kind, id, role }) => inspect(db => db.prepare(`
    SELECT answer.entity_id AS entityId, answer.catalog_source_entity_id AS sourceEntityId, allocation.target_revision + 1 AS revision
    FROM entity_separation_allocations AS allocation
    JOIN entity_separation_allocation_answers AS answer USING (allocation_id)
    WHERE allocation.target_kind = ? AND allocation.target_id = ? AND allocation.target_role = ? AND answer.catalog_source_entity_id IS NOT NULL
    ORDER BY allocation.target_revision DESC LIMIT 1
  `).get(kind, id, role) ?? null);
  const getAllocation = (db, allocationId) => {
    const row = db.prepare(`SELECT allocation.*, reviewed.plan_json, reviewed.operator_id,
        COALESCE(answer.recorded_at, reviewed.recorded_at) AS recorded_at, COALESCE(answer.revision, 1) AS revision,
        answer.entity_id, answer.review_at
      FROM entity_separation_allocations AS allocation
      JOIN entity_merge_revisions AS merge USING (merge_id)
      JOIN entity_review_request_revisions AS reviewed ON reviewed.request_id = merge.request_id
        AND reviewed.revision = merge.request_revision + 1 AND reviewed.state = 'approved'
      LEFT JOIN entity_separation_allocation_answers AS answer ON answer.allocation_id = allocation.allocation_id AND answer.revision = (
        SELECT MAX(revision) FROM entity_separation_allocation_answers WHERE allocation_id = allocation.allocation_id)
      WHERE allocation.allocation_id = ? AND merge.revision = allocation.merge_revision AND merge.active = 0`).get(allocationId);
    if (!row) return null;
    const { selection, effects, protectedDecisionIds } = JSON.parse(row.plan_json);
    const slot = entityReviewSlotKey({ kind: row.target_kind, id: row.target_id, role: row.target_role });
    const effect = effects.find(item => item.status === 'unresolved' && item.target.revision === row.target_revision
      && entityReviewSlotKey(item.target) === slot);
    if (!effect) fail('conflict', 'The exact allocation effect is unavailable.');
    return { allocationId, mergeId: row.merge_id, mergeRevision: row.merge_revision, operatorId: row.operator_id,
      recordedAt: row.recorded_at, selection, effect, protectedDecisionIds, revision: row.revision, entityId: row.entity_id, reviewAt: row.review_at };
  };
  service.getEntitySeparationAllocation = allocationId => inspect(db => getAllocation(db, allocationId));
  service.listPendingEntityReviews = (operatorId, limit) => inspect(db => db.prepare(`
    WITH pending AS (
      SELECT review.request_id AS requestId, json_extract(review.plan_json, '$.selection.action') AS kind,
        review.recorded_at AS recordedAt
      FROM entity_review_request_revisions AS review
      WHERE review.operator_id = ? AND review.state = 'pending' AND NOT EXISTS (
        SELECT 1 FROM entity_review_request_revisions AS newer WHERE newer.request_id = review.request_id AND newer.revision > review.revision)
      AND (json_extract(review.plan_json, '$.selection.action') <> 'preview-email-sender' OR (
        EXISTS (SELECT 1 FROM open_loops AS work WHERE work.loop_id = json_extract(review.plan_json, '$.selection.workId')
          AND work.revision = json_extract(review.plan_json, '$.selection.workRevision')
          AND work.state IN ('confirmed', 'decision-needed'))
        AND NOT EXISTS (SELECT 1 FROM entity_email_sender_revisions AS link
          WHERE link.source_external_id = json_extract(review.plan_json, '$.selection.email.sourceExternalId')
          AND link.source_version = json_extract(review.plan_json, '$.selection.email.sourceVersion'))))
      UNION ALL
      SELECT allocation.allocation_id, 'allocation', COALESCE(answer.recorded_at, review.recorded_at)
      FROM entity_separation_allocations AS allocation
      JOIN entity_merge_revisions AS merge ON merge.merge_id = allocation.merge_id AND merge.revision = allocation.merge_revision
      JOIN entity_review_request_revisions AS review ON review.request_id = merge.request_id AND review.revision = merge.request_revision + 1
      LEFT JOIN entity_separation_allocation_answers AS answer ON answer.allocation_id = allocation.allocation_id
        AND answer.revision = (SELECT MAX(revision) FROM entity_separation_allocation_answers WHERE allocation_id = allocation.allocation_id)
      WHERE review.operator_id = ? AND review.state = 'approved' AND answer.entity_id IS NULL
        AND (answer.review_at IS NULL OR answer.review_at <= ?)
    )
    SELECT requestId, kind FROM pending ORDER BY recordedAt DESC, requestId LIMIT ?
  `).all(operatorId, operatorId, new Date().toISOString(), limit));
  service.getPendingEntityReview = (selection, operatorId) => inspect(db => {
    const row = db.prepare(`SELECT request_id, operator_id, revision, plan_digest, state FROM entity_review_request_revisions
      WHERE subject_key = ? ORDER BY rowid DESC LIMIT 1`).get(entityReviewSubject(selection));
    return row?.operator_id === operatorId && row.state === 'pending'
      ? { requestId: row.request_id, requestRevision: row.revision, planDigest: row.plan_digest } : null;
  });
  service.reconcileEntityReview = (input, runtime) => {
    const request = command(input, runtime);
    guard(runtime);
    const result = inspect(db => replay(db, request));
    guard(runtime);
    return result;
  };
  service.recordEntityReviewRequest = (input, plan, runtime) => {
    const request = command(input, runtime);
    const { intent, principalId } = request;
    if (intent.action !== 'request-review') fail('invalid-request', 'A request-review intent is required.');
    return mutate(null, db => {
      guard(runtime);
      const previous = replay(db, request);
      if (previous) return previous;
      assertEntityReviewPlan(plan, intent.planDigest, intent.selection);
      ensureEntities(db, intent.selection);
      ensureTopology(db, intent.selection);
      const subjectKey = entityReviewSubject(intent.selection);
      const latest = reviewFromRow(db.prepare(`SELECT * FROM entity_review_request_revisions WHERE subject_key = ? ORDER BY rowid DESC LIMIT 1`)
        .get(subjectKey));
      const pending = latest?.state === 'pending' ? latest : null;
      const answered = intent.selection.action === 'preview-email-sender' && latest && latest.state !== 'pending'
        || db.prepare(`SELECT 1 FROM entity_review_request_revisions
          WHERE subject_key = ? AND plan_digest = ? AND state = 'rejected' LIMIT 1`).get(subjectKey, intent.planDigest);
      if ((pending?.requestId ?? null) !== intent.expectedRequestId || (pending?.revision ?? null) !== intent.expectedRequestRevision
        || pending && pending.operatorId !== principalId || answered) {
        fail('conflict', 'The pending Entity review changed or has already been answered.');
      }
      const at = nextTime(latest);
      const revision = pending && pending.plan.planDigest === intent.planDigest ? pending.revision : (pending?.revision ?? 0) + 1;
      const requestId = pending?.requestId ?? randomUUID();
      if (revision !== pending?.revision) append(db, { requestId, revision, subjectKey, operatorId: principalId, plan, state: 'pending', recordedAt: at });
      const result = saveReceipt(db, request, { schemaVersion: 1, action: 'review-request-receipt',
        logicalOperationId: intent.logicalOperationId, requestId, requestRevision: revision, planDigest: plan.planDigest }, at);
      guard(runtime);
      return result;
    });
  };
  service.answerEntityReview = (input, runtime) => {
    const request = command(input, runtime);
    const { intent, principalId } = request;
    if (intent.action !== 'answer-review') fail('invalid-request', 'An answer-review intent is required.');
    return mutate(null, db => {
      guard(runtime);
      const previous = replay(db, request);
      if (previous) return previous;
      const record = get(db, intent.requestId);
      if (!record || record.operatorId !== principalId || record.revision !== intent.expectedRevision || record.state !== 'pending'
        || record.plan.planDigest !== intent.planDigest) fail('conflict', 'The selected Entity review has changed or is unavailable.');
      const selection = record.plan.selection;
      const senderReview = selection.action === 'preview-email-sender';
      const candidate = entityReviewAnswerCandidate(selection, intent);
      const chosen = senderReview ? { ...selection, candidate } : selection;
      ensureEntities(db, chosen);
      ensureTopology(db, chosen);
      if (typeof runtime.assertReviewPending !== 'function' || runtime.assertReviewPending()?.then) {
        fail('unauthenticated', 'Current Attention review authority is required.');
      }
      const at = nextTime(record);
      const approved = intent.decision === 'approve';
      const separating = selection.action === 'preview-separation';
      const merge = approved && !senderReview ? separating
        ? { mergeId: selection.mergeId, mergeRevision: selection.mergeRevision + 1 }
        : { mergeId: randomUUID(), mergeRevision: 1 } : null;
      const allocations = approved && separating ? record.plan.effects.flatMap(effect => effect.status === 'unresolved'
        ? [{ allocationId: randomUUID(), target: effect.target }] : []) : [];
      append(db, { ...record, revision: record.revision + 1, state: approved ? 'approved' : 'rejected', recordedAt: at });
      const result = saveReceipt(db, request, {
        schemaVersion: 1, action: 'review-receipt', logicalOperationId: intent.logicalOperationId, requestId: record.requestId,
        requestRevision: intent.expectedRevision, planDigest: intent.planDigest, decision: intent.decision,
        allocationIds: allocations.map(item => item.allocationId), ...merge,
        ...(intent.candidate ? { candidate } : {})
      }, at);
      guard(runtime);
      // Commit state changes only after the final guard checks the reviewed state.
      if (approved && senderReview) commitEmailSender(db, { ...selection.email, ...candidate, expectedRevision: null });
      if (merge) {
        const { survivor, absorbed } = selection;
        db.prepare(`INSERT INTO entity_merge_revisions (merge_id, revision, survivor_entity_id, absorbed_entity_id,
          request_id, request_revision, active) VALUES (?, ?, ?, ?, ?, ?, ?)`)
          .run(merge.mergeId, merge.mergeRevision, survivor.entityId, absorbed.entityId, record.requestId, record.revision, separating ? 0 : 1);
        const insert = db.prepare(`INSERT INTO entity_separation_allocations (allocation_id, merge_id, merge_revision,
          target_kind, target_id, target_role, target_revision) VALUES (?, ?, ?, ?, ?, ?, ?)`);
        for (const { allocationId, target } of allocations) {
          insert.run(allocationId, merge.mergeId, merge.mergeRevision, target.kind, target.id, target.role, target.revision);
        }
      }
      return result;
    });
  };
  service.answerEntityAllocation = (input, runtime) => {
    const request = command(input, runtime);
    const { intent, principalId } = request;
    if (intent.action !== 'answer-allocation') fail('invalid-request', 'An answer-allocation intent is required.');
    return mutate(null, db => {
      guard(runtime);
      const previous = replay(db, request);
      if (previous) return previous;
      const record = getAllocation(db, intent.allocationId);
      if (!record || record.operatorId !== principalId || record.entityId || record.revision !== intent.expectedAllocationRevision
        || record.revision !== intent.expectedRequestRevision || !isDeepStrictEqual(record.effect.target, intent.target)
        || record.reviewAt && Date.parse(record.reviewAt) > Date.now()) fail('conflict', 'The exact allocation is no longer eligible.');
      if (intent.entityId && !record.effect.candidateEntityIds.includes(intent.entityId)) fail('conflict', 'The chosen Entity is outside this allocation.');
      if (intent.reviewAt && Date.parse(intent.reviewAt) <= Date.now()) fail('invalid-request', 'Select a future review time.');
      if (typeof runtime.assertReviewPending !== 'function' || runtime.assertReviewPending()?.then) {
        fail('unauthenticated', 'Current Attention allocation authority is required.');
      }
      const allocationRevision = record.revision + 1;
      const at = nextTime(record);
      const receipt = saveReceipt(db, request, { schemaVersion: 1, action: 'allocation-receipt',
        logicalOperationId: intent.logicalOperationId, allocationId: intent.allocationId, allocationRevision,
        target: intent.target, decision: intent.decision,
        ...(intent.entityId ? { entityId: intent.entityId } : { reviewAt: intent.reviewAt }) }, at);
      guard(runtime);
      const source = runtime.allocationSource;
      const catalogSource = intent.entityId && source?.kind === 'catalog' ? source.assertedId : null;
      if (intent.entityId) {
        // Catalog observations stay immutable. The answer below is their
        // placement revision. Other owners append their native association.
        const applied = source?.kind === 'catalog' ? Boolean(catalogSource && isDeepStrictEqual(source.target, intent.target))
          : source && appendEntityAllocationEffect(db, source, intent.target, intent.entityId, principalId);
        if (!applied) fail('conflict', 'The source association changed before allocation.');
      }
      db.prepare(`INSERT INTO entity_separation_allocation_answers
        (allocation_id, revision, entity_id, catalog_source_entity_id, review_at, recorded_at)
        VALUES (?, ?, ?, ?, ?, ?)`).run(intent.allocationId, allocationRevision, intent.entityId ?? null, catalogSource, intent.reviewAt ?? null, at);
      return receipt;
    });
  };
}
