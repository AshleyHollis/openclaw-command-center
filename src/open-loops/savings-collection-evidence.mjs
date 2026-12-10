import { maxSavingsComparisonBytes, parseSavingsComparisons } from '../native-ui/savings-comparison.mjs';
import { readVerifiedKnowledgeText, sameKnowledgeScope } from '../native-ui/topic-knowledge.mjs';

export async function readWatchedSavingsComparison({ source, reader, signal }) {
  if (!sameKnowledgeScope(source, await reader.scope())) throw new Error('The watched Knowledge store changed.');
  const files = await reader.attachments(source.recordId, '.json');
  const locator = files.find(file => file.sha256 === source.sha256);
  if (!locator) throw new Error('The watched Knowledge attachment is unavailable.');
  const text = await readVerifiedKnowledgeText({ locator, readAttachment: reader.attachment, signal, maxBytes: maxSavingsComparisonBytes });
  if (!sameKnowledgeScope(source, await reader.scope())) throw new Error('The watched Knowledge store changed.');
  return parseSavingsComparisons(text);
}
