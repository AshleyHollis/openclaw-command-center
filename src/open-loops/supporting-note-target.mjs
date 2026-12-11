const nonBlank = value => typeof value === 'string' && value.trim() !== '';
const captureKinds = new Set(['email', 'chat', 'note']);
const result = (status, extra = {}) => Object.freeze({ schemaVersion: 1, status, ...extra });

function selectFiledTarget(loop, filings, getSourceReference) {
  const selected = filings.filter(item => item.facts?.supportingNote);
  if (!selected.length) return result('none');
  if (selected.some(item => item.topicId !== loop.topicId || !nonBlank(item.facts.supportingNote.referenceId)
    || !nonBlank(item.facts.supportingNote.path) || !nonBlank(item.facts.supportingNote.observedRevision))) {
    return result('conflict', { reason: 'capture-note-identity-unavailable' });
  }
  const notes = new Set(selected.map(item => JSON.stringify([item.facts.supportingNote.referenceId, item.facts.supportingNote.path])));
  if (notes.size !== 1) return result('conflict', { reason: 'multiple-supporting-notes' });
  const latest = [...selected].sort((left, right) => Date.parse(left.observedAt) - Date.parse(right.observedAt)
    || left.observationId.localeCompare(right.observationId)).at(-1);
  const { referenceId, path, observedRevision } = latest.facts.supportingNote;
  const reference = getSourceReference(referenceId);
  if (!reference || reference.topicId !== loop.topicId || reference.referenceId !== referenceId
    || reference.sourceSystem !== 'obsidian' || reference.sourceKind !== 'note' || !nonBlank(reference.observedRevision)) {
    return result('conflict', { reason: 'supporting-note-reference-unavailable' });
  }
  const { sourceReferenceId, sourcePath, sourceReferenceVersion, sourceVersion } = latest.facts;
  const filing = nonBlank(sourceReferenceId) && getSourceReference(sourceReferenceId);
  if (!filing || filing.topicId !== loop.topicId || filing.referenceId !== sourceReferenceId || filing.sourceKind !== 'document'
    || !nonBlank(sourceReferenceVersion) || filing.observedRevision !== sourceReferenceVersion || sourceVersion !== sourceReferenceVersion
    || latest.source.externalId !== sourceReferenceId || !nonBlank(sourcePath)) {
    return result('conflict', { reason: 'filed-source-reference-unavailable' });
  }
  return result('ready', { target: Object.freeze({ topicId: loop.topicId, referenceId, path,
    expectedRevision: reference.observedRevision, captureObservationId: latest.observationId,
    upstreamSourceVersion: sourceVersion, retainedNoteRevision: observedRevision,
    filedSource: Object.freeze({ referenceId: sourceReferenceId, path: sourcePath, observedRevision: sourceReferenceVersion }) }) });
}

// Select from the loop's immutable capture evidence, never from a title, a
// nearby Topic Note, or a mutable email reader location. The Note owner still
// verifies the exact reference, path and revision before any filesystem write.
export function selectSupportingNoteTarget({ loop, observations, getSourceReference } = {}) {
  if (!loop || !Array.isArray(loop.evidenceObservationIds) || !Array.isArray(observations) || typeof getSourceReference !== 'function') {
    throw new TypeError('Supporting Note selection requires one loop, its evidence and a Source Reference reader.');
  }
  const evidenceIds = new Set(loop.evidenceObservationIds);
  const accepted = observations.filter(item => evidenceIds.has(item?.observationId) && item?.source?.system === 'command-center-capture');
  const captures = accepted.filter(item => captureKinds.has(item.source.kind));
  const filings = accepted.filter(item => item.source.kind === 'document');
  if (filings.length) return captures.length ? result('conflict', { reason: 'multiple-supporting-notes' })
    : selectFiledTarget(loop, filings, getSourceReference);
  if (!captures.length) return result('none');
  if (captures.some(item => !nonBlank(item.topicId) || item.topicId !== loop.topicId
    || !nonBlank(item.facts?.sourceReferenceId) || !nonBlank(item.facts?.sourcePath)
    || !nonBlank(item.facts?.sourceReferenceVersion) || !nonBlank(item.facts?.sourceVersion))) {
    return result('conflict', { reason: 'capture-note-identity-unavailable' });
  }
  const targetIds = new Set(captures.map(item => `${item.facts.sourceReferenceId}\u0000${item.facts.sourcePath}`));
  if (targetIds.size !== 1) return result('conflict', { reason: 'multiple-supporting-notes' });
  const latest = [...captures].sort((left, right) => Date.parse(left.observedAt) - Date.parse(right.observedAt)
    || left.observationId.localeCompare(right.observationId)).at(-1);
  const reference = getSourceReference(latest.facts.sourceReferenceId);
  if (!reference || reference.referenceId !== latest.facts.sourceReferenceId || reference.topicId !== loop.topicId
    || reference.sourceSystem !== 'obsidian' || reference.sourceKind !== 'note' || !nonBlank(reference.observedRevision)) {
    return result('conflict', { reason: 'supporting-note-reference-unavailable' });
  }
  return result('ready', { target: Object.freeze({ topicId: loop.topicId, referenceId: reference.referenceId,
    path: latest.facts.sourcePath, expectedRevision: reference.observedRevision,
    captureObservationId: latest.observationId, upstreamSourceVersion: latest.facts.sourceVersion,
    retainedNoteRevision: latest.facts.sourceReferenceVersion }) });
}
