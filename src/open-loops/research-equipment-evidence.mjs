import { createTopicKnowledgeReader, readVerifiedKnowledgeText, sameKnowledgeScope } from '../native-ui/topic-knowledge.mjs';
import { maxResearchOptionsBytes, parseResearchOptions, verifyEquipmentEvidence } from '../native-ui/research-options.mjs';
import { SourceServiceError } from '../sources/errors.mjs';

export async function verifyResearchEquipmentSource({ attachment, assetIndex }, {
  request, assertCurrent, signal = new AbortController().signal
}) {
  if (typeof request !== 'function') {
    throw new SourceServiceError('capability-unavailable', 'The authenticated equipment evidence reader is unavailable.');
  }
  const reader = createTopicKnowledgeReader({ connection: { connected: true, canRead: true }, request }, signal);
  try {
    assertCurrent();
    if (!sameKnowledgeScope(attachment, await reader.scope())) throw new Error('Knowledge store changed.');
    const files = await reader.attachments(attachment.id, '.json');
    const locator = files.find(file => file.path === attachment.path && file.sha256 === attachment.sha256);
    if (!locator) throw new Error('The reviewed attachment changed.');
    const source = await readVerifiedKnowledgeText({
      locator, readAttachment: reader.attachment, signal, maxBytes: maxResearchOptionsBytes
    });
    if (!parseResearchOptions(source).equipment[assetIndex]) {
      throw new SourceServiceError('not-applied', 'The selected equipment entry is unavailable in the original attachment.');
    }
    await verifyEquipmentEvidence(reader, attachment, locator);
    assertCurrent();
  } catch (error) {
    assertCurrent();
    if (error instanceof SourceServiceError) throw error;
    throw new SourceServiceError('not-applied', 'The original equipment attachment could not be verified in Knowledge.');
  }
}
