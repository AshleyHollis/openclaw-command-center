import { isDeepStrictEqual } from 'node:util';
import { findAcceptedEmailForNote, listAcceptedEmailCommitmentOutcomes, readEntityEmailNote } from '../open-loops/intake-accounting.mjs';
import { sourceError } from './errors.mjs';

const unavailable = () => sourceError('capability-unavailable', 'The complete Entity review inventory is unavailable.');
const exactText = value => typeof value === 'string' && value.trim() === value && value.length > 0;

export async function prepareEntityObservation(original, { metadata, prepareOriginal, assertReviewTopic, runtime, reserve }) {
  const decision = metadata.getDecisionObservation(original.observationId);
  const leased = [];
  const close = () => { for (const lease of leased) lease.close(); };
  const assertTopic = () => {
    if (decision?.topicId === undefined) return;
    if (typeof assertReviewTopic !== 'function') throw unavailable();
    assertReviewTopic(decision.topicId);
  };
  const assertCurrent = () => {
    runtime.assertCurrent();
    assertTopic();
    if (decision && metadata.getDecisionObservation(original.observationId)?.digest !== original.digest) throw unavailable();
    for (const lease of leased) lease.assertCurrent();
  };
  try {
    assertCurrent();
    const originals = decision ? decision.facts.sourceObservationIds : [original.observationId];
    if (!Array.isArray(originals) || originals.length > 24) throw unavailable();
    reserve(originals.length);
    for (const id of originals) {
      const item = metadata.getOpenLoopObservation(id);
      const { sourceVersion, sourceReferenceId, sourcePath, sourceReferenceVersion, obligationId, provenance } = item?.facts ?? {};
      if (item?.source.system !== 'command-center-capture' || item.source.kind !== 'email' || item.historicalBaseline
        || provenance !== 'explicit' || ![item.topicId, sourceVersion, sourceReferenceId, sourcePath, sourceReferenceVersion, obligationId].every(exactText)) {
        throw unavailable();
      }
      const note = { topicId: item.topicId, referenceId: sourceReferenceId, path: sourcePath, observedRevision: sourceReferenceVersion };
      const source = { sourceExternalId: item.source.externalId, sourceVersion };
      const accepted = () => {
        const binding = findAcceptedEmailForNote(metadata, note);
        if (binding?.sourceExternalId !== source.sourceExternalId || binding?.sourceVersion !== sourceVersion) return null;
        const current = readEntityEmailNote(metadata, binding)?.current;
        const outcome = listAcceptedEmailCommitmentOutcomes(metadata, source).find(({ outcomeId }) => outcomeId === obligationId);
        const loop = outcome && metadata.getOpenLoop(outcome.loopId);
        return current && loop?.topicId === note.topicId && loop.evidenceObservationIds.includes(id)
          && metadata.hasExactEmailCommitmentEvidence(loop.loopId, { ...source, outcomeId: obligationId }, note) ? { binding, outcome, current } : null;
      };
      const evidence = accepted();
      if (!evidence) throw unavailable();
      const lease = await prepareOriginal(evidence.current, runtime.assertCurrent, { retainContent: false });
      leased.push({ close: lease.close, assertCurrent() {
        lease.assertCurrent();
        if (lease.note?.revision !== evidence.current.observedRevision || !isDeepStrictEqual(accepted(), evidence)
          || metadata.getOpenLoopObservation(id)?.digest !== item.digest) throw unavailable();
      } });
    }
    assertCurrent();
    return { assertCurrent, close };
  } catch (error) { close(); throw error; }
}
