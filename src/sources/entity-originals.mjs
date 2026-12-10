import { sourceError } from './errors.mjs';
import { readAcceptedEmailNote } from '../open-loops/intake-accounting.mjs';

export function readEntityEmailNote(metadata, item) {
  const accepted = readAcceptedEmailNote(metadata, item);
  if (!accepted) return null;
  const revision = metadata.resolveEmailSupportingNoteRevision?.(item, accepted) ?? accepted.observedRevision;
  return { accepted, current: { ...accepted, observedRevision: revision } };
}

function unavailable() {
  return sourceError('source-recovery', 'The exact Entity evidence original is unavailable.');
}

async function prepareDocument(service, input, options) {
  let lease;
  try {
    return await service.documents.readOriginalDocument(input, async (owned, originalAttachmentKey) => {
      if (owned !== true) throw unavailable();
      lease = await service.prepareNotesRecall({ ...input, returnBytes: true }, options);
      return { ...lease, revision: lease.note.revision, originalAttachmentKey };
    });
  } catch (error) {
    lease?.close();
    throw error;
  }
}

export function prepareEntityHistoryOriginal(service, source, options) {
  if (source.sourceKind === 'document') return prepareDocument(service, source, options);
  return service.prepareNotesRecall(source, options);
}
