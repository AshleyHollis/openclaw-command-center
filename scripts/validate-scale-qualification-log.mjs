import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { FINALIZATION_PHASES } from '../src/acceptance-report.mjs';
import canonical from '../src/compatibility-tuple.json' with { type: 'json' };
import {
  RELEASE_FIXTURE_COUNTS,
  RELEASE_FIXTURE_IDENTITY,
  RELEASE_MEASUREMENTS,
  RELEASE_PERFORMANCE_VIEWPORT,
  assertPerformanceObservationWithinBudget,
  validateReleasePerformanceBaseline
} from '../src/performance-baseline.mjs';

function keys(value, expected, label) {
  assert.ok(value && typeof value === 'object' && !Array.isArray(value), `${label} must be an object`);
  assert.deepEqual(Object.keys(value).sort(), [...expected].sort(), `${label} fields differ`);
}

// Measurement metadata only. The journey supplies the receipt from the same
// launch that completed verifyHost; this does not admit a producer or baseline.
export function createScaleMeasurementIdentity(value) {
  keys(value, ['schemaVersion', 'hostVersion', 'hostReceipt', 'buildDigest', 'browser', 'viewport', 'fixtureIdentity', 'fixtureCounts'], 'measurement identity');
  assert.equal(value.schemaVersion, 1);
  assert.ok(typeof value.hostVersion === 'string' && /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$/u.test(value.hostVersion));
  keys(value.hostReceipt, ['schemaVersion', 'commit', 'sourceDigest', 'executableDigest', 'contractDigest', 'packageDigest', 'runtimeDigest'], 'host receipt');
  assert.equal(value.hostReceipt.schemaVersion, 2);
  assert.match(value.hostReceipt.commit, /^[a-f0-9]{40}$/u);
  for (const name of Object.keys(value.hostReceipt).filter(name => name.endsWith('Digest'))) assert.match(value.hostReceipt[name], /^sha256:[a-f0-9]{64}$/u);
  assert.match(value.buildDigest, /^[a-f0-9]{64}$/u);
  keys(value.browser, ['engine', 'playwrightVersion', 'version'], 'browser');
  assert.equal(value.browser.engine, 'chromium');
  for (const name of ['playwrightVersion', 'version']) assert.ok(typeof value.browser[name] === 'string' && value.browser[name].trim().length > 0);
  assert.deepEqual(value.viewport, RELEASE_PERFORMANCE_VIEWPORT);
  assert.equal(value.fixtureIdentity, RELEASE_FIXTURE_IDENTITY);
  assert.deepEqual(value.fixtureCounts, RELEASE_FIXTURE_COUNTS);
  return structuredClone(value);
}

// Historical timings provide the budget. The selected candidate supplies its own verified identity.
export function selectedScaleMeasurement({ hostVersion, hostReceipt, buildDigest, baseline }) {
  assert.equal(hostVersion, canonical.host.range.slice(1), 'Selected host version differs');
  assert.equal(hostReceipt?.commit, canonical.host.commit, 'Selected host commit differs');
  const historic = validateReleasePerformanceBaseline(baseline);
  return createScaleMeasurementIdentity({ schemaVersion: 1, hostVersion, hostReceipt, buildDigest,
    browser: historic.browser, viewport: RELEASE_PERFORMANCE_VIEWPORT,
    fixtureIdentity: RELEASE_FIXTURE_IDENTITY, fixtureCounts: RELEASE_FIXTURE_COUNTS });
}

function entries(log, marker) {
  return log.split(/\r?\n/u).filter(line => line.includes(marker))
    .map(line => JSON.parse(line.slice(line.indexOf(marker) + marker.length)));
}

export function validateScaleQualificationLog(log, baselineText, expectedMeasurement) {
  const results = entries(log, 'acceptance-scenario-result=');
  assert.equal(results.length, 1, 'scale attempt must emit one canonical completion receipt');
  const [result] = results;
  assert.equal(result.outcome, 'passed');
  assert.equal(result.scenario, 'scale-performance');
  assert.deepEqual(result.scenarioIds, ['scale-performance']);
  if (expectedMeasurement !== undefined) {
    // Historical bytes and budget remain the comparison, never this candidate's
    // new observations or a caller-selected replacement baseline.
    assert.equal(createHash('sha256').update(baselineText.replace(/\r\n/gu, '\n')).digest('hex'),
      '55d39b3694c49126f0d4ec74c0a00ad656fc6d32d48c5cc3a2b2eee8cc0fb8a8', 'Historical baseline bytes changed');
    const expected = createScaleMeasurementIdentity(expectedMeasurement);
    assert.deepEqual(createScaleMeasurementIdentity(result.evidence.measurementIdentity), expected, 'Measured candidate identity differs');
    assert.equal(result.buildDigest, expected.buildDigest);
    assert.equal(result.performanceQualified, false, 'Measurement is not formal qualification');
    assert.equal(Object.hasOwn(result, 'performanceBaseline'), false, 'Measurement cannot replace the baseline');
    assert.deepEqual(result.evidence.browser, expected.browser);
    assert.deepEqual(result.evidence.viewport, expected.viewport);
    assert.deepEqual(result.evidence.fixtureCounts, expected.fixtureCounts);
    keys(result.evidence.observations, RELEASE_MEASUREMENTS, 'observations');
    assert.deepEqual(entries(log, 'acceptance-finalization='), FINALIZATION_PHASES.flatMap(phase => [
      { schemaVersion: 1, scenario: 'scale-performance', phase, status: 'started' },
      { schemaVersion: 1, scenario: 'scale-performance', phase, status: 'passed' }
    ]), 'Scale finalization differs');
  }
  const baseline = validateReleasePerformanceBaseline(JSON.parse(baselineText));
  for (const name of RELEASE_MEASUREMENTS) assertPerformanceObservationWithinBudget(name, result.evidence.observations[name], baseline);
  return { status: 'scale-performance-within-budget', observations: result.evidence.observations,
    ...(expectedMeasurement !== undefined ? { measurementBound: true, performanceQualified: false, actionsAttested: false } : {}) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [logPath, expectedPath, ...extra] = process.argv.slice(2);
  assert.ok(logPath && extra.length === 0, 'usage: validate-scale-qualification-log.mjs <log> [expected-measurement.json]');
  const baselineText = await readFile(new URL('../test/fixtures/release-performance-baseline.native-workspace.v3.json', import.meta.url), 'utf8');
  const expected = expectedPath === undefined ? undefined : JSON.parse(await readFile(expectedPath, 'utf8'));
  console.log(JSON.stringify(validateScaleQualificationLog(await readFile(logPath, 'utf8'), baselineText, expected)));
}
