import { sourceError } from './errors.mjs';

function unavailable() {
  return sourceError('source-recovery', 'The exact Entity evidence original is unavailable.');
}

export async function prepareDocumentOriginal(service, input, prepareUnfiled) {
  let lease;
  try {
    return await service.documents.readOriginalDocument(input, async owned => {
      if (owned !== true) {
        if (!prepareUnfiled) throw unavailable();
        lease = await prepareUnfiled();
        return lease;
      }
      lease = await service.prepareNotesRecall({ ...input, returnBytes: true });
      return { ...lease, revision: lease.note.revision };
    });
  } catch (error) {
    lease?.close();
    throw error;
  }
}

export function prepareEntityHistoryOriginal(service, source) {
  if (source.sourceKind === 'document') return prepareDocumentOriginal(service, source);
  return service.prepareNotesRecall(source);
}
