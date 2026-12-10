import { AsyncLocalStorage } from 'node:async_hooks';
import { isDeepStrictEqual } from 'node:util';
import { digest } from '../attention/contracts.mjs';
import { ENTITY_REVIEW_CAPABILITY, ENTITY_REVIEW_REASON } from '../attention/source-policy.mjs';
import { assertEntityReviewPlan, entityReviewAnswerCandidate, normalizeEntityAllocationIntent, normalizeEntityReviewIntent, normalizeEntityReviewPublication } from './entity-review-contract.mjs';
import { sourceError } from './errors.mjs';

const proofByAttention = new WeakMap();
const unavailable = () => sourceError('not-found', 'The exact Entity review is unavailable.');
function reviewCommand(command) {
  try { return command(); } catch (error) {
    if (error?.name === 'CommandCenterMetadataError' && ['conflict', 'invalid-request', 'unauthenticated', 'recovery-only'].includes(error.code)) {
      throw sourceError(error.code, error.message);
    }
    throw error;
  }
}

export function createEntityReviewRequests({ metadata, attention, prepareReview, prepareAllocation }) {
  if (!metadata?.recordEntityReviewRequest || !attention?.ownerEpisodes || typeof prepareReview !== 'function') {
    throw new TypeError('Entity review requires its durable owner, plan verifier and Attention owner.');
  }
  let proofs = proofByAttention.get(attention);
  if (!proofs) {
    proofs = new AsyncLocalStorage();
    const proofFor = occurrence => {
      const proof = proofs.getStore();
      if (!proof || digest(proof.occurrence) !== digest(occurrence)) throw unavailable();
      proof.guard();
      return proof;
    };
    attention.registerSourceCapability({
      sourceCapabilityId: ENTITY_REVIEW_CAPABILITY, sourceKind: 'operational', monitoring: false, actions: [],
      verifyTransition: occurrence => proofFor(occurrence).terminal,
      deriveEvidence: occurrence => proofFor(occurrence).facts
    });
    proofByAttention.set(attention, proofs);
  }
  function assertOperator(runtime) {
    if (typeof runtime?.principalId !== 'string' || !runtime.principalId.trim()
      || typeof runtime.assertCurrent !== 'function' || runtime.assertCurrent()?.then) {
      throw sourceError('unauthenticated', 'Current Entity review operator authority is required.');
    }
  }
  function readLocal(requestId, runtime) {
    assertOperator(runtime);
    const record = metadata.getEntityReviewRequest(requestId);
    if (record?.operatorId !== runtime.principalId) throw unavailable();
    return record;
  }
  function currentRecord(record, runtime, assertPlanCurrent) {
    assertOperator(runtime);
    if (assertPlanCurrent?.()?.then) throw sourceError('unauthenticated', 'The Entity plan commit fence must be synchronous.');
    const latest = readLocal(record.requestId, runtime);
    if (latest.revision !== record.revision || latest.plan.planDigest !== record.plan.planDigest) {
      throw sourceError('conflict', 'The Entity review changed during publication.');
    }
  }
  async function verify(selection, planDigest, runtime, candidate) {
    assertOperator(runtime);
    const owner = await prepareReview(structuredClone(selection), runtime, candidate);
    if (typeof owner?.assertCurrent !== 'function') throw unavailable();
    const assertCurrent = () => {
      assertOperator(runtime);
      if (owner.assertCurrent()?.then) throw sourceError('unauthenticated', 'The Entity plan commit fence must be synchronous.');
    };
    const close = () => owner.close?.();
    try {
      assertCurrent();
      const plan = structuredClone(owner.plan);
      assertEntityReviewPlan(plan, planDigest, selection);
      return { plan, context: owner.context, assertCurrent, close };
    } catch (error) { close(); throw error; }
  }
  async function publish(record, runtime, assertPlanCurrent) {
    const terminal = record.state !== 'pending';
    const { requestId, revision, recordedAt } = record;
    const guard = () => currentRecord(record, runtime, assertPlanCurrent);
    const { planDigest } = record.plan;
    return publishEpisode({ requestId, revision, recordedAt, terminal, guard, version: planDigest,
      facts: { requestId, requestRevision: revision, planDigest, decisionPending: !terminal } });
  }
  async function publishEpisode({ requestId, revision, recordedAt, terminal, facts, guard, version }) {
    guard();
    const occurrence = { schemaVersion: 1, sourceCapabilityId: ENTITY_REVIEW_CAPABILITY,
      attentionReason: ENTITY_REVIEW_REASON, stableSubjectId: requestId, occurrenceId: `${requestId}:${revision}`,
      occurrenceVersion: digest([version, revision]), occurredAt: recordedAt, evidenceFacts: {},
      ...(terminal ? { transitionEvidence: { state: 'resolved' } } : {}) };
    const result = await proofs.run({ occurrence, facts, guard, terminal }, () => attention.ingestOccurrence(occurrence, { assertCurrent: guard }));
    guard();
    if (result.episode?.state !== (terminal ? 'Resolved' : 'Active')
      || Object.entries(facts).some(([name, value]) => result.episode.evidenceFacts[name] !== value)) {
      throw sourceError('conflict', 'The current Attention review could not be verified.');
    }
    return result.episode;
  }
  function readAllocationLocal(allocationId, runtime) {
    assertOperator(runtime);
    const record = metadata.getEntitySeparationAllocation(allocationId);
    if (record?.operatorId !== runtime.principalId) throw unavailable();
    return record;
  }
  function allocationGuard(record, runtime, proof) {
    return () => {
      if (!isDeepStrictEqual(readAllocationLocal(record.allocationId, runtime), record)) {
        throw sourceError('conflict', 'The exact Entity allocation changed.');
      }
      if (proof?.assertCurrent()?.then) throw sourceError('unauthenticated', 'The Entity allocation fence must be synchronous.');
    };
  }
  function publishAllocation(record, guard) {
    const { allocationId, revision, recordedAt, reviewAt, entityId } = record;
    const terminal = Boolean(entityId);
    const facts = { requestId: allocationId, requestRevision: revision, allocationId, allocationRevision: revision,
      decisionPending: !terminal, ...(reviewAt ? { reviewAt } : {}) };
    return publishEpisode({ requestId: allocationId, revision, recordedAt, guard, facts, terminal,
      version: digest([record.effect, entityId, reviewAt]) });
  }
  function publishedEpisode(id, revision, terminal, guard) {
    return attention.ownerEpisodes(ENTITY_REVIEW_CAPABILITY, guard).find(episode =>
      episode.stableSubjectId === id && episode.state === (terminal ? 'Resolved' : 'Active')
      && episode.evidenceFacts.requestRevision === revision && episode.evidenceFacts.decisionPending === !terminal);
  }
  async function withAllocationProof(record, runtime, apply, destination) {
    if (typeof prepareAllocation !== 'function') throw sourceError('capability-unavailable', 'The Entity allocation verifier is unavailable.');
    const proof = await prepareAllocation(record, runtime, destination);
    try {
      const guard = allocationGuard(record, runtime, proof);
      guard();
      return await apply(guard, proof.source, proof.context);
    } finally { proof.close?.(); }
  }
  async function readAllocation(allocationId, runtime, includeContext = false) {
    const record = readAllocationLocal(allocationId, runtime);
    const pending = guard => publishedEpisode(allocationId, record.revision, Boolean(record.entityId), guard)
      ? {} : { publication: 'pending', requestRevision: record.revision };
    if (record.entityId) {
      return { allocationId, state: 'allocated', ...pending(allocationGuard(record, runtime)) };
    }
    return withAllocationProof(record, runtime, (guard, _source, context) => {
      const publication = pending(guard);
      if (record.reviewAt && Date.parse(record.reviewAt) > Date.now()) {
        return { allocationId, state: 'deferred', reviewAt: record.reviewAt, ...publication };
      }
      return { schemaVersion: 1, action: 'allocation-review', requestId: allocationId, requestRevision: record.revision,
        mergeId: record.mergeId, allocationId, allocationRevision: record.revision, effect: record.effect,
        ...publication, ...(includeContext ? { context } : {}) };
    });
  }
  function refreshAllocation(record, runtime) {
    return record.entityId ? publishAllocation(record, allocationGuard(record, runtime))
      : withAllocationProof(record, runtime, guard => publishAllocation(record, guard));
  }
  async function readReview(requestId, runtime, includeContext = false) {
    const record = readLocal(requestId, runtime);
    if (record.state !== 'pending') {
      const episode = publishedEpisode(requestId, record.revision, true, () => currentRecord(record, runtime));
      return { requestId, state: record.state, ...(episode ? {} : { publication: 'pending', requestRevision: record.revision }) };
    }
    const verified = await verify(record.plan.selection, record.plan.planDigest, runtime);
    try {
      const episode = publishedEpisode(requestId, record.revision, false, () => currentRecord(record, runtime, verified.assertCurrent));
      return { schemaVersion: 1, action: 'review-request', requestId, requestRevision: record.revision,
        ...(episode ? { publication: 'available', attentionEpisodeId: episode.episodeId } : { publication: 'pending' }), plan: verified.plan,
        ...(includeContext ? { context: verified.context } : {}) };
    } finally { verified.close(); }
  }
  return Object.freeze({
    readAllocation,
    read: readReview,
    async recoverPublication(input, runtime) {
      const { requestId, expectedRevision, kind } = normalizeEntityReviewPublication(input);
      const record = kind === 'allocation' ? readAllocationLocal(requestId, runtime) : readLocal(requestId, runtime);
      if (record.revision !== expectedRevision) throw sourceError('conflict', 'The Entity review changed before publication recovery.');
      if (kind === 'allocation') await refreshAllocation(record, runtime);
      else if (record.state !== 'pending') await publish(record, runtime);
      else {
        const verified = await verify(record.plan.selection, record.plan.planDigest, runtime);
        try { await publish(record, runtime, verified.assertCurrent); } finally { verified.close(); }
      }
      return { requestId, requestRevision: expectedRevision, publication: 'available' };
    },
    async inbox(input, runtime) {
      assertOperator(runtime);
      if (input.requestId !== undefined) {
        const read = input.kind === 'allocation' ? readAllocation : readReview;
        return read(input.requestId, runtime, true);
      }
      const pending = metadata.listPendingEntityReviews(runtime.principalId, 25);
      const listed = new Set(pending.map(item => item.requestId));
      const rows = [];
      // A saved terminal answer may be absent from the pending work list
      // while its previous, active Attention revision still needs closing.
      for (const episode of attention.ownerEpisodes(ENTITY_REVIEW_CAPABILITY, () => assertOperator(runtime))) {
        if (rows.length >= 25) break;
        if (episode.state !== 'Active' || listed.has(episode.stableSubjectId)) continue;
        const allocation = episode.evidenceFacts.allocationId === episode.stableSubjectId;
        const record = allocation ? metadata.getEntitySeparationAllocation(episode.stableSubjectId)
          : metadata.getEntityReviewRequest(episode.stableSubjectId);
        if (record?.operatorId !== runtime.principalId || record.revision <= episode.evidenceFacts.requestRevision) continue;
        rows.push({ requestId: episode.stableSubjectId, kind: allocation ? 'allocation' : record.plan.selection.action,
          publicationPending: true });
        listed.add(episode.stableSubjectId);
      }
      rows.push(...pending);
      assertOperator(runtime);
      return { items: rows.slice(0, 24), ...(rows.length > 24 ? { limited: true } : {}) };
    },
    async answerAllocation(input, runtime) {
      const intent = normalizeEntityAllocationIntent(input);
      const prior = reviewCommand(() => metadata.reconcileEntityReview(intent, runtime));
      if (prior) return prior;
      const record = readAllocationLocal(intent.allocationId, runtime);
      if (record.entityId || record.revision !== intent.expectedAllocationRevision || record.revision !== intent.expectedRequestRevision
        || !isDeepStrictEqual(record.effect.target, intent.target)) throw sourceError('conflict', 'The exact Entity allocation changed.');
      if (intent.entityId && !record.effect.candidateEntityIds.includes(intent.entityId)) {
        throw sourceError('conflict', 'The chosen Entity is outside this allocation.');
      }
      const receipt = await withAllocationProof(record, runtime, (guard, allocationSource) => {
        const assertReviewPending = () => {
          guard();
          if (!attention.ownerEpisodes(ENTITY_REVIEW_CAPABILITY, guard).some(item => item.stableSubjectId === record.allocationId
            && item.state === 'Active' && item.evidenceFacts.requestRevision === record.revision
            && item.evidenceFacts.allocationRevision === record.revision)) throw unavailable();
        };
        return reviewCommand(() => metadata.answerEntityAllocation(intent, {
          ...runtime, assertCurrent: guard, assertReviewPending, allocationSource
        }));
      }, intent.entityId);
      await refreshAllocation(readAllocationLocal(record.allocationId, runtime), runtime);
      return receipt;
    },
    reconcileAllocation(input, runtime) {
      return reviewCommand(() => metadata.reconcileEntityReview(normalizeEntityAllocationIntent(input), runtime));
    },
    async request(input, runtime) {
      const intent = normalizeEntityReviewIntent(input);
      if (intent.action !== 'request-review') throw sourceError('invalid-request', 'Select a request-review intent.');
      const prior = reviewCommand(() => metadata.reconcileEntityReview(intent, runtime));
      if (prior) return prior;
      const verified = await verify(intent.selection, intent.planDigest, runtime);
      try {
        const receipt = reviewCommand(() => metadata.recordEntityReviewRequest(intent, verified.plan, { ...runtime, assertCurrent: verified.assertCurrent }));
        const record = readLocal(receipt.requestId, runtime);
        if (record.revision === receipt.requestRevision) await publish(record, runtime, verified.assertCurrent);
        return receipt;
      } finally { verified.close(); }
    },
    async answer(input, runtime) {
      const intent = normalizeEntityReviewIntent(input);
      if (intent.action !== 'answer-review') throw sourceError('invalid-request', 'Select an answer-review intent.');
      const prior = reviewCommand(() => metadata.reconcileEntityReview(intent, runtime));
      if (prior) return prior;
      const record = readLocal(intent.requestId, runtime);
      if (record.state !== 'pending' || record.revision !== intent.expectedRevision || record.plan.planDigest !== intent.planDigest) {
        throw sourceError('conflict', 'The selected Entity review has changed.');
      }
      const candidate = entityReviewAnswerCandidate(record.plan.selection, intent);
      const verified = await verify(record.plan.selection, intent.planDigest, runtime, candidate);
      const assertReviewPending = () => {
        currentRecord(record, runtime, verified.assertCurrent);
        const rows = attention.ownerEpisodes(ENTITY_REVIEW_CAPABILITY, verified.assertCurrent);
        if (!rows.some(item => item.stableSubjectId === record.requestId && item.state === 'Active'
          && item.evidenceFacts.requestRevision === record.revision && item.evidenceFacts.planDigest === intent.planDigest)) throw unavailable();
      };
      let receipt;
      try { receipt = reviewCommand(() => metadata.answerEntityReview(intent, { ...runtime, assertCurrent: verified.assertCurrent, assertReviewPending })); }
      finally { verified.close(); }
      await publish(readLocal(intent.requestId, runtime), runtime);
      if (prepareAllocation) {
        for (const allocationId of receipt.allocationIds) await refreshAllocation(readAllocationLocal(allocationId, runtime), runtime);
      }
      return receipt;
    },
    reconcile(input, runtime) {
      return reviewCommand(() => metadata.reconcileEntityReview(normalizeEntityReviewIntent(input), runtime));
    }
  });
}
