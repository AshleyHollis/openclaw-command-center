import { sourceError } from '../sources/errors.mjs';
import { createTopicAnalysisRunner, topicAnalysisRunId } from './analysis-runner.mjs';
import { normalizeEvidenceFacts, sha256 } from './analysis-evidence.mjs';
import { createProductionTopicAnalyzer } from './production-analyzer.mjs';

function publicResult(run) {
  if (!run || typeof run.runId !== 'string' || !run.runId) throw sourceError('unavailable', 'Topic Analysis did not return a durable run identity.');
  return Object.freeze({
    status: run.outcome === 'success' ? 'applied' : run.outcome === 'failed' ? 'failed' : 'running',
    analysisId: run.runId,
    observedRevision: run.runId
  });
}

function providerOperationId(logicalOperationId) {
  return logicalOperationId ? `analysis-provider:${logicalOperationId}` : undefined;
}

function manualStatus(metadata, topicId) {
  const basis = metadata.getManualAnalysisBasis(topicId);
  if (!basis) throw sourceError('source-recovery', 'Topic Analysis requires an active Topic and one verified Note Folder.');
  const run = metadata.getLatestManualAnalysis(topicId);
  const ready = { status: 'ready', evaluatedCount: 0, proposalCount: 0, reason: 'Run a check of the current Topic name and category.', proposals: [] };
  if (run?.baselineCursor?.topicId !== topicId || run.baselineCursor.basisDigest !== sha256(basis)) return ready;
  if (run.outcome === 'failed') return { ...ready, ...publicResult(run), reason: 'Topic Analysis could not verify a result. Run a new check.' };
  if (run.outcome !== 'success' || run.evaluatedCount !== 1) return ready;
  const proposals = [];
  if (run.proposalCount) {
    const proposal = metadata.getTopicProposal(run.successCursor.proposalId);
    if (proposal?.state !== 'pending' || proposal.affectedTopicIds.length !== 1 || proposal.affectedTopicIds[0] !== topicId) return ready;
    const evidenceFacts = normalizeEvidenceFacts(metadata.listTopicAnalysisEvidence(proposal.proposalId, { currentOnly: true }));
    if (sha256({ proposal, evidenceFacts }) !== run.successCursor.proposalDigest) return ready;
    proposals.push({ proposalId: proposal.proposalId, operation: proposal.operation, paraCategory: proposal.after.paraCategory,
      reason: proposal.rationale, evidence: evidenceFacts.map(item => item.fact) });
  }
  const reason = proposals.length ? 'The Topic name requests a different category. Review the proposed change.' :
    `Checked this ${basis.topic.paraCategory} Topic for an explicit Project, Area, Resource or Archive directive in its name. No new change needs review.`;
  return { ...publicResult(run), evaluatedCount: 1, proposalCount: proposals.length, reason, proposals };
}

export function createManualTopicAnalysisProvider({ metadata, assertCurrent } = {}) {
  const runner = createTopicAnalysisRunner({ metadata, analyzer: createProductionTopicAnalyzer() });
  const check = request => {
    if (typeof assertCurrent !== 'function' || assertCurrent()?.then || request?.assertCurrent?.()?.then) throw sourceError('unauthenticated', 'Topic Analysis requires current authority.');
  };
  return Object.freeze({
    status(input) {
      check(input);
      const result = manualStatus(metadata, input.topicId);
      check(input);
      return result;
    },
    async run(input) {
      check(input);
      const runId = topicAnalysisRunId(providerOperationId(input.logicalOperationId));
      return publicResult(await runner.runManual({ topicId: input.topicId, logicalOperationId: input.logicalOperationId, runId, assertCurrent: () => check(input) }));
    },
    reconcile(logicalOperationId, input) {
      check(input);
      const run = metadata.getTopicAnalysisRun(topicAnalysisRunId(providerOperationId(logicalOperationId)));
      // A missing run proves non-delivery only here: the scoped run and its
      // local effects share one transaction. A lost applied receipt must fail.
      if (!run) return input.applied || input.resultIdentity ? null : { outcome: 'not-applied' };
      if (run.baselineCursor?.topicId !== input.topicId || (input.resultIdentity && input.resultIdentity !== run.runId)) throw sourceError('conflict', 'The analysis receipt does not match this Topic.');
      return publicResult(run);
    }
  });
}

export function createTopicAnalysisProvider({ getRunner, metadata, onCompleted } = {}) {
  if (typeof getRunner !== 'function' || !metadata) throw new TypeError('Topic Analysis provider requires its production runner and metadata.');
  const durableRun = (analysisId) => (metadata.listTopicAnalysisRuns?.() ?? []).find((run) => run.runId === analysisId) ?? null;
  return Object.freeze({
    async run(input = {}) {
      const runner = getRunner();
      if (!runner || typeof runner.run !== 'function') throw sourceError('capability-unavailable', 'Topic Analysis is not ready.', { capability: 'analysis' });
      // The source mutation coordinator owns bridge idempotency. The runner's
      // journal remains available to scheduler/tool callers, but must not
      // compete for the same logical operation record at this boundary.
      const result = publicResult(await runner.run({ trigger: input.trigger ?? 'manual', topicId: input.topicId, logicalOperationId: providerOperationId(input.logicalOperationId) }));
      await onCompleted?.(result);
      return result;
    },
    async status() {
      const run = (metadata.listTopicAnalysisRuns?.() ?? []).at(-1);
      return run ? publicResult(run) : Object.freeze({ status: 'ready' });
    },
    read(analysisId) {
      const run = durableRun(analysisId);
      return run ? publicResult(run) : null;
    },
    reconcile(logicalOperationId) {
      const innerOperationId = providerOperationId(logicalOperationId);
      const operation = innerOperationId && metadata.getOperation?.(innerOperationId);
      const candidateRun = innerOperationId && durableRun(operation?.observedRevision ?? topicAnalysisRunId(innerOperationId));
      const committedRun = ['success', 'failed'].includes(candidateRun?.outcome) ? candidateRun : null;
      try {
        const result = operation?.resultIdentity ? publicResult(JSON.parse(operation.resultIdentity)) : committedRun ? publicResult(committedRun) : null;
        if (!result) return null;
        void Promise.resolve(onCompleted?.(result)).catch(() => {});
        return result;
      } catch { return null; }
    }
  });
}
