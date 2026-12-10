import { readFinanceKnowledgeSource } from '../native-ui/finance-knowledge-source.mjs';
import { latestFinanceDebits } from '../native-ui/finance-recurring.mjs';
import { createTopicKnowledgeReader, sameKnowledgeScope } from '../native-ui/topic-knowledge.mjs';
import { SourceServiceError } from '../sources/errors.mjs';

/** Verify the original under the same operator before the metadata owner commits the observed charge. */
export async function verifySubscriptionChargeEvidence(input, { request, assertCurrent, signal = new AbortController().signal }) {
  if (typeof request !== 'function') throw new SourceServiceError('capability-unavailable', 'The authenticated Knowledge statement reader is unavailable.');
  const reader = createTopicKnowledgeReader({ connection: { connected: true, canRead: true }, request }, signal);
  const { evidence } = input;
  const unavailable = () => new SourceServiceError('not-applied', 'The original later charge could not be verified in Knowledge.');
  let scope, posting;
  try {
    assertCurrent();
    scope = await reader.scope();
    if (input.scope && !sameKnowledgeScope(input.scope, scope)) throw unavailable();
    const candidates = (await reader.attachments(evidence.recordId, '.csv')).filter(item => item.sha256 === evidence.sha256);
    if (candidates.length !== 1) throw unavailable();
    const [locator] = candidates;
    const records = await readFinanceKnowledgeSource({ locator, signal, readAttachment: reader.attachment });
    posting = records[evidence.row - 1];
    const currentFiles = await reader.attachments(evidence.recordId, '.csv');
    if (!currentFiles.some(file => file.path === locator.path && file.sha256 === locator.sha256) ||
        !sameKnowledgeScope(scope, await reader.scope())) throw unavailable();
  } catch (error) {
    assertCurrent();
    if (error instanceof SourceServiceError) throw error;
    throw unavailable();
  }
  assertCurrent();
  if (!posting || !posting.accountId || posting.direction === 'credit' ||
      (posting.direction !== 'debit' && posting.amountCents >= 0)) {
    throw new SourceServiceError('not-applied', 'Review this later charge. The original statement does not identify an exact account debit.');
  }
  const charge = latestFinanceDebits([posting]).get(input.id);
  if (charge?.date !== input.date || charge?.cents !== input.cents) {
    throw new SourceServiceError('not-applied', 'Review this later charge. It does not match the saved subscription and the original statement.');
  }
  return scope;
}
