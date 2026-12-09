import { sourceError } from './errors.mjs';

function unavailable() {
  return sourceError('source-recovery', 'The exact Entity evidence original is unavailable.');
}

async function prepareDocument(service, input) {
  let lease;
  try {
    return await service.documents.readOriginalDocument(input, async owned => {
      if (owned !== true) throw unavailable();
      lease = await service.prepareNotesRecall({ ...input, returnBytes: true });
      return { ...lease, revision: lease.note.revision };
    });
  } catch (error) {
    lease?.close();
    throw error;
  }
}

export function prepareEntityHistoryOriginal(service, source) {
  if (source.sourceKind === 'document') return prepareDocument(service, source);
  return service.prepareNotesRecall(source);
}
