import { maxSavingsComparisonBytes, parseSavingsComparisons, retailerCollectionTargets } from '../native-ui/savings-comparison.mjs';
import { createTopicKnowledgeReader, readVerifiedKnowledgeText, sameKnowledgeScope } from '../native-ui/topic-knowledge.mjs';
import { SourceServiceError } from '../sources/errors.mjs';

export async function verifyRetailerCollection({ action, source, collection }, { request, assertCurrent, signal = new AbortController().signal }) {
  if (typeof request !== 'function') throw new SourceServiceError('capability-unavailable', 'The authenticated Knowledge reader is unavailable.');
  const reader = createTopicKnowledgeReader({ connection: { connected: true, canRead: true }, request }, signal);
  const changed = () => new SourceServiceError('not-applied', 'Open the exact watched Knowledge attachment to review the retailer listing again.');
  let data;
  try {
    assertCurrent();
    const scope = await reader.scope();
    if (!sameKnowledgeScope(scope, source)) throw changed();
    const files = await reader.attachments(source.recordId, '.json');
    const locator = files.find(file => file.sha256 === source.sha256);
    if (!locator) throw changed();
    const text = await readVerifiedKnowledgeText({ locator, readAttachment: reader.attachment, signal, maxBytes: maxSavingsComparisonBytes });
    if (!sameKnowledgeScope(scope, await reader.scope())) throw changed();
    data = parseSavingsComparisons(text);
  } catch (error) {
    assertCurrent();
    if (error instanceof SourceServiceError) throw error;
    throw changed();
  }
  assertCurrent();
  if (!retailerCollectionTargets(data).some(({ target }) => Object.keys(target).every(key => target[key] === collection[key]))) {
    throw new SourceServiceError('not-applied', action === 'replace'
      ? 'This version changes the retailer listing or shopping scope. Remove collection settings before replacing the watch.'
      : 'The listing, pack or shopping scope does not match the watched attachment.');
  }
}
