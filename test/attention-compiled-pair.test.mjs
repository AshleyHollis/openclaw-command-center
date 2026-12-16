import test from 'node:test';
import assert from 'node:assert/strict';

const intakeResumeOnly = process.env.COMMAND_CENTER_ATTENTION_SCENARIO === 'intake-resume';
const journey = intakeResumeOnly ? 'installed Intake recovers an exact assignment after lost response' : 'installed following Attention successor uses native Workboard and accepted fictional email';
test(journey, {
  skip: process.env.COMMAND_CENTER_ATTENTION_QUALIFICATION !== '1' && 'Explicit isolated installed-pair qualification only.',
  timeout: 900_000
}, async context => {
  const { exerciseAttentionCompiledJourney } = await import('./support/attention-compiled-journey.mjs');
  const result = await exerciseAttentionCompiledJourney({ signal: context.signal, intakeResumeOnly });
  assert.equal(result.assertionsCompleted, true);
  if (intakeResumeOnly) {
    assert.deepEqual(result.milestones, ['exact-admitted-outcome-via-installed-Intake', 'lost-assignment-response-and-restart',
      'competing-assignment-refused', 'producer-retry-preserved-sibling-and-cursor',
      ...(process.env.COMMAND_CENTER_ATTENTION_EVIDENCE_DIR
        ? ['exact-release-plan-and-native-draft', 'installed-verification-separate-from-scope', 'exact-quote-pair-and-recorded-revision'] : []),
      'missing-note-restored-and-sibling-retried']);
    const [unresolved, , missing] = result.acceptedPlanDigests;
    assert.notEqual(unresolved, missing);
    assert.deepEqual(result.acceptedPlanDigests, [unresolved, unresolved, missing, missing, missing]);
    assert.equal(result.lostResponseRace, 'passed');
  }
  context.diagnostic(`attention-compiled-pair=${JSON.stringify(result)}`);
});
