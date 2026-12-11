import { readFinancePostingEvidence } from '../native-ui/finance-knowledge-source.mjs';
import { latestFinanceDebits } from '../native-ui/finance-recurring.mjs';
import { createTopicKnowledgeReader } from '../native-ui/topic-knowledge.mjs';
import { SourceServiceError } from '../sources/errors.mjs';

/** Verify the original under the same operator before the metadata owner commits the observed charge. */
export async function verifySubscriptionChargeEvidence(input, { request, assertCurrent, signal = new AbortController().signal }) {
  if (typeof request !== 'function') throw new SourceServiceError('capability-unavailable', 'The authenticated Knowledge statement reader is unavailable.');
  const reader = createTopicKnowledgeReader({ connection: { connected: true, canRead: true }, request }, signal);
  const unavailable = () => new SourceServiceError('not-applied', 'The original later charge could not be verified in Knowledge.');
  let original;
  try {
    assertCurrent();
    original = await readFinancePostingEvidence({ reader, reference: input.evidence, scope: input.scope, signal });
  } catch (error) {
    assertCurrent();
    if (error instanceof SourceServiceError) throw error;
    throw unavailable();
  }
  assertCurrent();
  const { posting, scope } = original;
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
