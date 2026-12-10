import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { FINALIZATION_PHASES } from '../src/acceptance-report.mjs';
import compatibility from '../src/compatibility-tuple.json' with { type: 'json' };
import {
  RELEASE_FIXTURE_COUNTS, RELEASE_FIXTURE_IDENTITY, RELEASE_MEASUREMENTS, RELEASE_PERFORMANCE_VIEWPORT,
  assertPerformanceObservationWithinBudget, releasePerformanceIdentity, validateReleasePerformanceBaseline
} from '../src/performance-baseline.mjs';

const historicalBaselineSha256 = '55d39b3694c49126f0d4ec74c0a00ad656fc6d32d48c5cc3a2b2eee8cc0fb8a8';
const scenario = 'scale-performance';
const digest = /^sha256:[a-f0-9]{64}$/u;
const hostDigests = ['sourceDigest', 'executableDigest', 'contractDigest', 'packageDigest', 'runtimeDigest'];

function requireKeys(value, keys, label) {
  assert.ok(value && typeof value === 'object' && !Array.isArray(value), label);
  assert.deepEqual(Object.keys(value).sort(), [...keys].sort(), label);
}

export function createScaleMeasurementIdentity(value) {
  requireKeys(value, ['schemaVersion', 'hostVersion', 'hostReceipt', 'buildDigest', 'browser',
    'viewport', 'fixtureIdentity', 'fixtureCounts'], 'Invalid scale measurement identity');
  assert.equal(value.schemaVersion, 1);
  assert.match(value.hostVersion, /^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/u);
  assert.match(value.buildDigest, /^[a-f0-9]{64}$/u);
  requireKeys(value.hostReceipt, ['schemaVersion', 'commit', ...hostDigests], 'Invalid scale host receipt');
  assert.equal(value.hostReceipt.schemaVersion, 2);
  assert.match(value.hostReceipt.commit, /^[a-f0-9]{40}$/u);
  for (const key of hostDigests) assert.match(value.hostReceipt[key], digest, key);
  requireKeys(value.browser, ['engine', 'playwrightVersion', 'version'], 'Invalid scale browser identity');
  assert.equal(value.browser.engine, 'chromium');
  assert.equal(value.browser.playwrightVersion, releasePerformanceIdentity.playwrightVersion);
  assert.ok(typeof value.browser.version === 'string' && value.browser.version.trim());
  assert.deepEqual(value.viewport, RELEASE_PERFORMANCE_VIEWPORT);
  assert.equal(value.fixtureIdentity, RELEASE_FIXTURE_IDENTITY);
  assert.deepEqual(value.fixtureCounts, RELEASE_FIXTURE_COUNTS);
  return structuredClone(value);
}

export function selectedScaleMeasurement({ hostVersion, hostReceipt, buildDigest, baseline }) {
  assert.equal(hostVersion, compatibility.host.range.slice(1), 'Unexpected performance host version');
  assert.equal(hostReceipt.commit, compatibility.host.commit, 'Unexpected performance host commit');
  const { browser, viewport, fixtureIdentity, fixtureCounts } = validateReleasePerformanceBaseline(baseline);
  return createScaleMeasurementIdentity({ schemaVersion: 1, hostVersion, hostReceipt, buildDigest,
    browser, viewport, fixtureIdentity, fixtureCounts });
}

export function validateScaleQualificationLog(log, baselineText, expectedIdentity) {
  const normalizedBaseline = baselineText.replace(/\r\n/gu, '\n');
  assert.equal(createHash('sha256').update(normalizedBaseline).digest('hex'), historicalBaselineSha256,
    'Historical performance baseline bytes differ');
  const baseline = validateReleasePerformanceBaseline(JSON.parse(normalizedBaseline));
  const events = [...log.matchAll(/acceptance-(scenario-result|scenario-failure|finalization)=(\{[^\r\n]*\})/gu)];
  assert.equal(events.length, FINALIZATION_PHASES.length * 2 + 1, 'Expected complete scale finalization and one receipt');
  const [last] = events.slice(-1);
  assert.equal(last[1], 'scenario-result', 'Scale completion must follow finalization');
  const result = JSON.parse(last[2]);
  assert.equal(result.schemaVersion, 1);
  assert.equal(result.outcome, 'passed');
  assert.equal(result.scenario, scenario);
  assert.deepEqual(result.scenarioIds, [scenario]);
  assert.equal(result.performanceQualified, false);
  assert.equal(result.performanceBaseline, undefined);
  const expectedFinalization = FINALIZATION_PHASES.flatMap(phase =>
    ['started', 'passed'].map(status => ({ schemaVersion: 1, scenario, phase, status })));
  assert.deepEqual(events.slice(0, -1).map(([, kind, value]) => {
    assert.equal(kind, 'finalization');
    return JSON.parse(value);
  }), expectedFinalization);

  const { evidence } = result;
  const measured = createScaleMeasurementIdentity(evidence.measurementIdentity);
  if (expectedIdentity) assert.deepEqual(measured, createScaleMeasurementIdentity(expectedIdentity), 'Measured candidate identity differs');
  assert.equal(result.buildDigest, measured.buildDigest);
  assert.deepEqual(evidence.browser, measured.browser);
  assert.deepEqual(evidence.viewport, measured.viewport);
  assert.deepEqual(evidence.fixtureCounts, measured.fixtureCounts);
  requireKeys(evidence.observations, RELEASE_MEASUREMENTS, 'Unexpected performance measurements');
  for (const name of RELEASE_MEASUREMENTS) assertPerformanceObservationWithinBudget(name, evidence.observations[name], baseline);
  return { status: 'scale-performance-within-budget', measurementBound: Boolean(expectedIdentity),
    performanceQualified: false, actionsAttested: false, observations: evidence.observations };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [logPath] = process.argv.slice(2);
  assert.ok(logPath, 'usage: validate-scale-qualification-log.mjs <log>');
  const { pinnedHost, parseHostDescriptor, verifyHost } = await import('../src/host-harness.mjs');
  const { readBuiltReceipt, assertBuiltDigest } = await import('../src/build.mjs');
  const descriptor = parseHostDescriptor();
  await verifyHost(descriptor);
  const buildReceipt = await readBuiltReceipt();
  await assertBuiltDigest(buildReceipt);
  const baselineText = await readFile(new URL('../test/fixtures/release-performance-baseline.native-workspace.v3.json', import.meta.url), 'utf8');
  const expected = selectedScaleMeasurement({ hostVersion: pinnedHost.packageVersion,
    hostReceipt: { schemaVersion: descriptor.schemaVersion, commit: descriptor.commit, ...descriptor.integrity },
    buildDigest: buildReceipt.digest, baseline: JSON.parse(baselineText) });
  console.log(JSON.stringify(validateScaleQualificationLog(await readFile(logPath, 'utf8'), baselineText, expected)));
}
