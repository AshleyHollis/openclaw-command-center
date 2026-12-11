import { createTopicKnowledgeReader, sameKnowledgeScope } from '../native-ui/topic-knowledge.mjs';
import { parseFinanceDate } from '../native-ui/finance-csv.mjs';
import { sourceError } from '../sources/errors.mjs';
import { zonedDateAtNine } from './reminder-coordinator.mjs';
import { readWatchedSavingsComparison } from './savings-collection-evidence.mjs';

export async function previewInsuranceSchedule({ source, policyIndex, checkOn, timeZone, now }, { request, assertCurrent, signal = new AbortController().signal }) {
  if (!Number.isSafeInteger(policyIndex) || policyIndex < 0) throw sourceError('invalid-request', 'Choose a policy from the watched comparison.');
  try { parseFinanceDate(checkOn); }
  catch { throw sourceError('invalid-request', 'Choose a calendar date before renewal.'); }
  if (typeof request !== 'function') throw sourceError('capability-unavailable', 'The authenticated Knowledge reader is unavailable.');
  const reader = createTopicKnowledgeReader({ connection: { connected: true, canRead: true }, request }, signal);
  let comparison;
  try {
    comparison = await readWatchedSavingsComparison({ source, reader, signal });
  } catch {
    assertCurrent();
    throw sourceError('not-applied', 'Refresh the exact watched comparison before reviewing the insurance check.');
  }
  assertCurrent();
  const policy = comparison.policies[policyIndex];
  if (!policy) throw sourceError('not-applied', 'The selected policy is unavailable in the watched comparison.');
  const checkAt = zonedDateAtNine(checkOn, timeZone);
  if (checkOn >= policy.renewalOn || Date.parse(checkAt) <= now().getTime()) {
    throw sourceError('invalid-request', 'Choose a future check at 9 am before the policy renews.');
  }
  const options = [
    { kind: 'policy', provider: policy.current.provider, recordId: policy.current.evidence },
    ...policy.quotes.map(quote => ({ kind: 'quote', provider: quote.provider, recordId: quote.evidence }))
  ];
  const versions = new Map();
  for (const { recordId } of options) {
    if (!recordId || versions.has(recordId)) continue;
    let version = null;
    try {
      const { revision, hash } = await reader.checkRecord(recordId, source);
      if (Number.isSafeInteger(revision) && revision > 0 && typeof hash === 'string' && /^[a-f0-9]{64}$/u.test(hash)) version = { revision, hash };
    } catch {
      // An unavailable citation stays visible in review without contributing a version.
    }
    assertCurrent();
    versions.set(recordId, version);
  }
  if (!sameKnowledgeScope(source, await reader.scope())) throw sourceError('not-applied', 'The watched Knowledge store changed during review.');
  assertCurrent();
  return { name: policy.name, renewalOn: policy.renewalOn, checkOn, checkAt, timeZone,
    sources: options.map(option => ({ ...option, version: versions.get(option.recordId) ?? null })) };
}
