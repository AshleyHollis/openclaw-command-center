import { digest } from '../attention/contracts.mjs';
import { sourceError } from './errors.mjs';
import { isEntitySeparationTarget } from './entity-separation-plan.mjs';
import { entityReviewSlots as slots } from './entity-review-slots.mjs';

const text = (value, max = 300) => typeof value === 'string' && value.length > 0 && value.length <= max
  && value.trim() === value && !/[\u0000-\u001f\u007f]/u.test(value);
const revision = value => Number.isSafeInteger(value) && value >= 1;
const isDigest = value => typeof value === 'string' && /^sha256:[a-f0-9]{64}$/u.test(value);
const closed = (value, keys) => value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const invalid = () => sourceError('invalid-request', 'Select an exact Entity review and revision.');
const ids = (value, max) => Array.isArray(value) && value.length <= max && Array.from(value).every(id => text(id)) && new Set(value).size === value.length;
const validMember = value => closed(value, ['entityId', 'entityRevision', 'topologyRevision']) && text(value.entityId)
  && revision(value.entityRevision) && Number.isSafeInteger(value.topologyRevision) && value.topologyRevision >= 0;

export function normalizeEntityReviewSelection(input) {
  if (input?.action === 'preview-email-sender') {
    const { schemaVersion, candidate, workId, workRevision, email } = input;
    if (!closed(input, ['schemaVersion', 'action', 'candidate', 'workId', 'workRevision', 'email'])
      || schemaVersion !== 1 || !(candidate === null || validMember(candidate)) || !text(workId) || !revision(workRevision)
      || !closed(email, ['sourceExternalId', 'sourceVersion', 'outcomeId', 'noteRevision'])
      || !text(email.sourceExternalId, 500) || ![email.sourceVersion, email.outcomeId, email.noteRevision].every(value => text(value))) throw invalid();
    return structuredClone(input);
  }
  const separation = input?.action === 'preview-separation';
  if (!closed(input, ['schemaVersion', 'action', 'survivor', 'absorbed', ...(separation ? ['mergeId', 'mergeRevision'] : [])])
    || input.schemaVersion !== 1 || !(separation || input.action === 'preview-merge')
    || !validMember(input.survivor) || !validMember(input.absorbed) || input.survivor.entityId === input.absorbed.entityId
    || separation && (!text(input.mergeId) || !revision(input.mergeRevision))) throw invalid();
  return structuredClone(input);
}

export function entityReviewPlanDigest(plan) {
  return digest({ selection: normalizeEntityReviewSelection(plan.selection), effects: plan.effects, protectedDecisionIds: plan.protectedDecisionIds });
}

export function normalizeEntityReviewPublication(input) {
  if (!closed(input, ['schemaVersion', 'action', 'kind', 'requestId', 'expectedRevision'])
    || input.schemaVersion !== 1 || input.action !== 'recover-review-publication'
    || !['review', 'allocation'].includes(input.kind) || !text(input.requestId) || !revision(input.expectedRevision)) throw invalid();
  return { kind: input.kind, requestId: input.requestId, expectedRevision: input.expectedRevision };
}

export function normalizeEntityReviewIntent(input) {
  const { schemaVersion, action, logicalOperationId, planDigest } = input ?? {};
  if (schemaVersion !== 1 || !text(logicalOperationId) || !isDigest(planDigest)) throw invalid();
  const base = { schemaVersion, action, logicalOperationId, planDigest };
  if (action === 'request-review') {
    const { expectedRequestId, expectedRequestRevision } = input;
    if (!closed(input, [...Object.keys(base), 'selection', 'expectedRequestId', 'expectedRequestRevision'])
      || !(expectedRequestId === null && expectedRequestRevision === null || text(expectedRequestId) && revision(expectedRequestRevision))) throw invalid();
    return { ...base, selection: normalizeEntityReviewSelection(input.selection), expectedRequestId, expectedRequestRevision };
  }
  if (action === 'answer-review') {
    const { requestId, expectedRevision, decision, candidate } = input;
    const choosing = Object.hasOwn(input, 'candidate');
    if (!closed(input, [...Object.keys(base), 'requestId', 'expectedRevision', 'decision', ...(choosing ? ['candidate'] : [])])
      || !text(requestId) || !revision(expectedRevision) || !['approve', 'reject'].includes(decision)
      || choosing && (decision !== 'approve' || !validMember(candidate))) throw invalid();
    return { ...base, requestId, expectedRevision, decision, ...(choosing ? { candidate: structuredClone(candidate) } : {}) };
  }
  throw invalid();
}

export function normalizeEntityAllocationIntent(input) {
  const { schemaVersion, action, logicalOperationId, requestId, expectedRequestRevision, allocationId,
    expectedAllocationRevision, target, decision, entityId, reviewAt } = input ?? {};
  const allocating = decision === 'allocate';
  const date = !allocating && typeof reviewAt === 'string'
    && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/u.test(reviewAt)
    ? Date.parse(reviewAt) : NaN;
  const base = { schemaVersion, action, logicalOperationId, requestId, expectedRequestRevision,
    allocationId, expectedAllocationRevision, target, decision };
  if (!closed(input, [...Object.keys(base), allocating ? 'entityId' : 'reviewAt'])
    || schemaVersion !== 1 || action !== 'answer-allocation' || !text(logicalOperationId) || !text(allocationId)
    || requestId !== allocationId || !revision(expectedRequestRevision) || !revision(expectedAllocationRevision)
    || !isEntitySeparationTarget(target) || !(allocating ? text(entityId) : decision === 'defer' && Number.isFinite(date))) throw invalid();
  return { ...base, target: structuredClone(target), ...(allocating ? { entityId } : { reviewAt: new Date(date).toISOString() }) };
}

export function entityReviewSubject({ action, survivor, absorbed, mergeId, workId }) {
  if (action === 'preview-email-sender') return digest({ action, workId });
  return digest({ action, members: [survivor.entityId, absorbed.entityId].sort(), mergeId: mergeId ?? null });
}

export function entityReviewAnswerCandidate(selection, intent) {
  const choosing = selection.action === 'preview-email-sender' && selection.candidate === null && intent.decision === 'approve';
  if (choosing !== Boolean(intent.candidate)) throw invalid();
  return intent.candidate ?? selection.candidate;
}

export function entityReviewTopologyMatches(selection, member, topology) {
  if ((topology?.topologyRevision ?? 0) !== member.topologyRevision) return false;
  if (selection.action !== 'preview-separation') return !topology?.active;
  return Boolean(topology?.active && topology.mergeId === selection.mergeId && topology.mergeRevision === selection.mergeRevision
    && topology.survivorEntityId === selection.survivor.entityId && topology.absorbedEntityId === selection.absorbed.entityId);
}

export function assertEntityReviewPlan(plan, expectedDigest, expectedSelection) {
  if (!closed(plan, ['schemaVersion', 'action', 'selection', 'planDigest', 'effects', 'protectedDecisionIds'])
    || plan.schemaVersion !== 1 || plan.action !== 'review-plan'
    || !Array.isArray(plan.effects) || plan.effects.length > 100
    || !ids(plan.protectedDecisionIds, 100)
    || plan.planDigest !== expectedDigest || plan.planDigest !== entityReviewPlanDigest(plan)
    || digest(plan.selection) !== digest(expectedSelection)) {
    throw sourceError('conflict', 'The Entity review plan has changed.');
  }
  const { survivor, absorbed, action, candidate, email } = plan.selection;
  if (action === 'preview-email-sender') {
    const [effect] = plan.effects;
    const target = slots.email({ ...email, revision: 1 });
    if (plan.effects.length !== 1 || plan.protectedDecisionIds.length || !closed(effect, ['status', 'target', 'entityId', 'witnessIds'])
      || effect.status !== (candidate ? 'link-on-approval' : 'choose-sender') || effect.entityId !== (candidate?.entityId ?? null)
      || !isEntitySeparationTarget(effect.target) || digest(effect.target) !== digest(target) || !ids(effect.witnessIds, 1) || !isDigest(effect.witnessIds[0])) throw invalid();
    return;
  }
  const members = [survivor.entityId, absorbed.entityId];
  const seen = new Set();
  for (const effect of plan.effects) {
    if (!isEntitySeparationTarget(effect?.target) || !ids(effect.witnessIds, 16)) throw invalid();
    const { kind, id, role } = effect.target;
    const key = JSON.stringify([kind, id, role]);
    if (seen.has(key)) throw invalid();
    seen.add(key);
    const common = ['status', 'target', 'witnessIds'];
    if (action === 'preview-merge') {
      if (!closed(effect, [...common, 'entityId', 'assertedEntityId']) || effect.status !== 'resolve-to-survivor'
        || effect.entityId !== survivor.entityId || !members.includes(effect.assertedEntityId)) throw invalid();
    } else if (effect.status === 'allocated') {
      if (!closed(effect, [...common, 'entityId']) || !members.includes(effect.entityId) || !effect.witnessIds.length) throw invalid();
    } else if (!closed(effect, [...common, 'reason', 'candidateEntityIds']) || effect.status !== 'unresolved'
      || !['ambiguous-identity-evidence', 'missing-identity-evidence', 'protected-identity'].includes(effect.reason)
      || !ids(effect.candidateEntityIds, 2) || !effect.candidateEntityIds.every(id => members.includes(id))) throw invalid();
  }
}
