import { inspectEmailIntakeResumeSelection } from './intake-accounting.mjs';
import { SourceServiceError, sourceError } from '../sources/errors.mjs';
import { normalizeNotePath } from '../sources/note-path.mjs';
import { effectiveSourceLocator } from '../sources/reference.mjs';

export function createEmailIntakeResumeOwner({ metadata, sourceService, now = () => new Date().toISOString() }) {
  const identity = (input, authority) => ({
    schemaVersion: input.schemaVersion,
    logicalOperationId: input.logicalOperationId,
    principalId: authority.principalId,
    selection: {
      schemaVersion: input.schemaVersion, sourceExternalId: input.sourceExternalId, sourceVersion: input.sourceVersion,
      outcomeId: input.outcomeId, expectedOutcomeRevision: input.expectedOutcomeRevision,
      topicId: input.topicId, expectedTopicRevision: input.expectedTopicRevision
    }
  });
  function retainedReference(selected) {
    const references = metadata.listSourceReferences(selected.topicId).filter(reference => reference.sourceSystem === 'obsidian');
    const folders = references.filter(reference => reference.sourceKind === 'note_folder');
    if (folders.length !== 1) throw sourceError('source-recovery', 'The selected Topic lacks one verified Note Folder.');
    const path = normalizeNotePath(selected.notePath);
    const folder = effectiveSourceLocator(metadata, folders[0]).replace(/[/\\]+$/u, '');
    const expectedPath = folder + '/' + path;
    const notes = references.filter(reference => reference.sourceKind === 'note'
      && reference.observedRevision === selected.retainedNoteRevision && effectiveSourceLocator(metadata, reference) === expectedPath);
    if (notes.length !== 1) throw sourceError('source-recovery', 'The exact retained Note is unavailable in the selected Topic.');
    return { referenceId: notes[0].referenceId, path };
  }
  return Object.freeze({
    async apply(input, authority) {
      const command = identity(input, authority);
      const replay = metadata.replayEmailIntakeResume(command, authority.assertCurrent);
      if (replay) return replay;
      const selected = inspectEmailIntakeResumeSelection(metadata, command.selection);
      const evidence = retainedReference(selected);
      try {
        return await sourceService.commitWithExactNoteRevision({
          schemaVersion: 1, topicId: selected.topicId, referenceId: evidence.referenceId, path: evidence.path,
          observedRevision: selected.retainedNoteRevision
        }, assertEvidenceCurrent => metadata.commitEmailIntakeResume({
          ...command, sourceReferenceId: evidence.referenceId, observedAt: now()
        }, { assertCurrent: authority.assertCurrent, assertEvidenceCurrent }));
      } catch (error) {
        if (error instanceof SourceServiceError && ['source-recovery', 'not-found', 'conflict'].includes(error.code)) {
          // An identical request may have committed while this one awaited the Note fence.
          const committed = metadata.replayEmailIntakeResume(command, authority.assertCurrent);
          if (committed) return committed;
        }
        throw error;
      }
    },
    reconcile(input, authority) {
      return metadata.replayEmailIntakeResume(identity(input, authority), authority.assertCurrent)
        ?? Object.freeze({ schemaVersion: 1, status: 'unknown' });
    }
  });
}
