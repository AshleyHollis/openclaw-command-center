import { sourceError } from './errors.mjs';
import { sanitizedPublicValue } from '../topics/analysis-evidence.mjs';

function validateReport(value) {
  const invalid = () => { throw sourceError('unavailable', 'Topic Analysis returned an invalid report.'); };
  try {
    sanitizedPublicValue(value, 'Topic Analysis');
    if (!['ready', 'applied', 'failed'].includes(value.status) || value.evaluatedCount !== (value.status === 'applied' ? 1 : 0) ||
        typeof value.reason !== 'string' || !Array.isArray(value.proposals) || value.proposals.length !== value.proposalCount ||
        value.proposalCount > value.evaluatedCount) invalid();
    for (const proposal of value.proposals) {
      if (Object.keys(proposal).some(key => !['proposalId', 'operation', 'paraCategory', 'reason', 'evidence'].includes(key)) ||
          !/^sha256:[a-f0-9]{64}$/u.test(proposal.proposalId) || !['archive', 'recategorize', 'restore'].includes(proposal.operation) ||
          !['area', 'project', 'archive', 'resource'].includes(proposal.paraCategory) || typeof proposal.reason !== 'string' ||
          !Array.isArray(proposal.evidence) || proposal.evidence.length !== 1 || typeof proposal.evidence[0] !== 'string') invalid();
    }
  } catch { invalid(); }
}

export function unavailableAnalysis() {
  throw sourceError('capability-unavailable', 'Topic Analysis capability is unavailable.', { capability: 'analysis' });
}
export function createAnalysisAdapter({ provider, topicId } = {}) {
  const request = (input) => {
    if (!input?.input || typeof input.input !== 'object' || Array.isArray(input.input)) throw sourceError('invalid-request', 'Topic Analysis input must be an object.');
    if (Object.keys(input.input).length !== 0) throw sourceError('invalid-request', 'Topic Analysis input does not support caller-defined fields.');
    return { ...input, topicId };
  };
  const normalize = (value, read = false) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw sourceError('unavailable', 'Topic Analysis provider returned an invalid result.');
    const allowed = ['status', 'analysisId', 'observedRevision'];
    if (read && ['evaluatedCount', 'proposalCount', 'reason', 'proposals'].some(key => key in value)) {
      validateReport(value);
      allowed.push('evaluatedCount', 'proposalCount', 'reason', 'proposals');
    }
    for (const key of Object.keys(value)) if (!allowed.includes(key)) throw sourceError('unavailable', 'Topic Analysis provider returned an unsupported result field.');
    if (typeof value.status !== 'string' || value.status.trim() === '') throw sourceError('unavailable', 'Topic Analysis provider returned no status.');
    return Object.freeze({ ...value });
  };
  return Object.freeze({
    status: typeof provider?.status === 'function' ? async (input = {}) => normalize(await provider.status({ ...input, topicId }), true) : unavailableAnalysis,
    run: typeof provider?.run === 'function' ? async (input = {}) => normalize(await provider.run(request(input))) : unavailableAnalysis
  });
}
