import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { FINALIZATION_PHASES } from '../src/acceptance-report.mjs';
import { RELEASE_FIXTURE_COUNTS, RELEASE_FIXTURE_IDENTITY, RELEASE_MEASUREMENTS } from '../src/performance-baseline.mjs';
import { createScaleMeasurementIdentity, selectedScaleMeasurement, validateScaleQualificationLog } from '../scripts/validate-scale-qualification-log.mjs';
import canonical from '../src/compatibility-tuple.json' with { type: 'json' };

const baselineText = await readFile(new URL('./fixtures/release-performance-baseline.native-workspace.v3.json', import.meta.url), 'utf8');
const hash = `sha256:${'a'.repeat(64)}`;
const expected = { schemaVersion: 1, hostVersion: '2026.10.3', hostReceipt: { schemaVersion: 2, commit: 'a'.repeat(40),
  sourceDigest: hash, executableDigest: hash, contractDigest: hash, packageDigest: hash, runtimeDigest: hash },
  buildDigest: 'b'.repeat(64), browser: { engine: 'chromium', playwrightVersion: '1.63.0', version: '153.0.8010.12' },
  viewport: { width: 1440, height: 900 }, fixtureIdentity: RELEASE_FIXTURE_IDENTITY, fixtureCounts: RELEASE_FIXTURE_COUNTS };
const completion = () => ({ schemaVersion: 1, outcome: 'passed', scenario: 'scale-performance', scenarioIds: ['scale-performance'],
  buildDigest: expected.buildDigest, performanceQualified: false, evidence: { measurementIdentity: structuredClone(expected),
    browser: expected.browser, viewport: expected.viewport, fixtureCounts: expected.fixtureCounts,
    observations: Object.fromEntries(RELEASE_MEASUREMENTS.map(name => [name, 1])) } });
const finalizers = FINALIZATION_PHASES.flatMap(phase => ['started', 'passed'].map(status => ({ schemaVersion: 1, scenario: 'scale-performance', phase, status })));
const log = (result = completion(), finalization = finalizers) => [...finalization.map(value => `# acceptance-finalization=${JSON.stringify(value)}`),
  `# acceptance-scenario-result=${JSON.stringify(result)}`].join('\n');

test('direct scale measurement binds current metadata without changing evidence class or budgets', () => {
  const result = validateScaleQualificationLog(log(), baselineText, expected);
  assert.equal(result.measurementBound, true);
  assert.equal(result.performanceQualified, false);
  assert.equal(result.actionsAttested, false);
  assert.equal(Object.hasOwn(result, 'performanceBaseline'), false);
  assert.deepEqual(createScaleMeasurementIdentity(expected), expected);
  assert.equal(validateScaleQualificationLog(log(), baselineText).status, 'scale-performance-within-budget');
});

test('selected candidate measurement binds current host and build while retaining the historical budget', () => {
  const receipt = { ...expected.hostReceipt, commit: canonical.host.commit };
  const selected = selectedScaleMeasurement({ hostVersion: canonical.host.range.slice(1), hostReceipt: receipt,
    buildDigest: expected.buildDigest, baseline: JSON.parse(baselineText) });
  const value = completion();
  value.evidence.measurementIdentity = structuredClone(selected);
  value.evidence.browser = structuredClone(selected.browser);
  const measured = validateScaleQualificationLog(log(value), baselineText, selected);
  assert.equal(measured.measurementBound, true);
  assert.equal(measured.performanceQualified, false);
  for (const changed of [
    { hostVersion: '2026.1.1', hostReceipt: receipt },
    { hostVersion: canonical.host.range.slice(1), hostReceipt: { ...receipt, commit: 'f'.repeat(40) } }
  ]) assert.throws(() => selectedScaleMeasurement({ ...changed, buildDigest: expected.buildDigest, baseline: JSON.parse(baselineText) }));
  value.evidence.measurementIdentity.hostReceipt.runtimeDigest = `sha256:${'f'.repeat(64)}`;
  assert.throws(() => validateScaleQualificationLog(log(value), baselineText, selected), /Measured candidate identity differs/u);
});

test('every measured receipt field and candidate identity must match explicit input', () => {
  for (const name of Object.keys(expected)) {
    const missing = structuredClone(expected); delete missing[name];
    assert.throws(() => createScaleMeasurementIdentity(missing));
  }
  for (const name of Object.keys(expected.hostReceipt)) {
    const result = completion(); result.evidence.measurementIdentity.hostReceipt[name] = name === 'schemaVersion' ? 1 : name === 'commit' ? 'c'.repeat(40) : `sha256:${'c'.repeat(64)}`;
    assert.throws(() => validateScaleQualificationLog(log(result), baselineText, expected), undefined, name);
  }
  for (const mutate of [
    value => { value.evidence.measurementIdentity.hostVersion = '2026.10.4'; },
    value => { value.evidence.measurementIdentity.buildDigest = 'c'.repeat(64); },
    value => { value.buildDigest = 'c'.repeat(64); },
    value => { value.evidence.measurementIdentity.browser.version = 'fictional-other-browser'; },
    value => { value.evidence.browser = { ...expected.browser, playwrightVersion: '0.0.0' }; },
    value => { value.evidence.measurementIdentity.viewport.width = 320; },
    value => { value.evidence.viewport = { width: 320, height: 900 }; },
    value => { value.evidence.measurementIdentity.fixtureCounts.conversations = 100; },
    value => { value.evidence.fixtureCounts = { ...expected.fixtureCounts, noteFiles: 1 }; },
    value => { value.evidence.measurementIdentity.fixtureIdentity = `sha256:${'c'.repeat(64)}`; },
    value => { value.evidence.measurementIdentity.extra = true; },
    value => { delete value.evidence.measurementIdentity; },
    value => { value.performanceQualified = true; },
    value => { value.performanceBaseline = {}; },
    value => { value.outcome = 'failed'; },
    value => { value.scenarioIds = ['diagnostic-scale-startup']; }
  ]) {
    const result = completion(); mutate(result);
    assert.throws(() => validateScaleQualificationLog(log(result), baselineText, expected));
  }
});

test('all eight observations retain original budget and positive finite requirements', () => {
  for (const name of RELEASE_MEASUREMENTS) for (const value of [0, -1, Infinity, NaN, 1e9, '1', undefined]) {
    const result = completion(); result.evidence.observations[name] = value;
    assert.throws(() => validateScaleQualificationLog(log(result), baselineText, expected));
  }
  const result = completion(); result.evidence.observations.extra = 1;
  assert.throws(() => validateScaleQualificationLog(log(result), baselineText, expected));
});

test('baseline bytes and canonical completion/finalization cannot be replaced or omitted', () => {
  assert.throws(() => validateScaleQualificationLog(log(), baselineText + '\n', expected), /baseline bytes/u);
  assert.doesNotThrow(() => validateScaleQualificationLog(log(), baselineText.replace(/\r?\n/gu, '\r\n'), expected));
  assert.throws(() => validateScaleQualificationLog('', baselineText, expected));
  assert.throws(() => validateScaleQualificationLog(log() + '\n' + log(), baselineText, expected));
  for (const changed of [[], finalizers.slice(1), [...finalizers, finalizers[0]], [...finalizers].reverse(),
    finalizers.map((entry, index) => index === 1 ? { ...entry, status: 'failed' } : entry)]) {
    assert.throws(() => validateScaleQualificationLog(log(completion(), changed), baselineText, expected));
  }
});

test('qualification launcher binds the workflow source, host provenance and candidate archive before issuing outputs', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cc-qualification-selection-'));
  try {
    const script = fileURLToPath(new URL('../scripts/select-release-qualification.mjs', import.meta.url));
    const output = path.join(root, 'output');
    const sourceCommit = 'd'.repeat(40);
    const provenance = { schemaVersion: 1, image: 'ghcr.io/ashleyhollis/openclaw@' + hash,
      hostVersion: canonical.host.range.slice(1), sourceCommit: canonical.host.commit,
      receipt: { ...expected.hostReceipt, commit: canonical.host.commit } };
    const archive = Buffer.from('Fictional candidate archive bytes.');
    const digest = createHash('sha256').update(archive).digest('hex');
    const receipt = { kind: 'command-center-plugin-artifact', pluginId: 'command-center',
      sourceCommit, buildDigest: expected.buildDigest, archive: { sha256: digest, sizeBytes: archive.length } };
    const run = async ({ candidate = receipt, host = provenance, bytes = archive } = {}) => {
      await Promise.all([
        writeFile(path.join(root, 'receipt.json'), JSON.stringify(candidate)),
        writeFile(path.join(root, 'command-center.tgz'), bytes),
        writeFile(output, '')
      ]);
      return spawnSync(process.execPath, [script, root], {
        env: { ...process.env, GITHUB_SHA: sourceCommit, GITHUB_RUN_ID: '123', GITHUB_OUTPUT: output,
          HOST_PROVENANCE: JSON.stringify(host) }, encoding: 'utf8'
      });
    };
    const result = await run();
    assert.equal(result.status, 0, result.stderr);
    const outputs = Object.fromEntries((await readFile(output, 'utf8')).trim().split('\n').map(line => {
      const equals = line.indexOf('=');
      return [line.slice(0, equals), line.slice(equals + 1)];
    }));
    const selection = { sourceCommit, workflowRun: '123', hostImage: provenance.image,
      hostVersion: provenance.hostVersion, hostReceipt: provenance.receipt, buildDigest: receipt.buildDigest };
    assert.deepEqual(JSON.parse(outputs.selection), selection);
    assert.deepEqual(JSON.parse(outputs.measurement), selectedScaleMeasurement({ ...selection, baseline: JSON.parse(baselineText) }));
    assert.equal(outputs.archive_sha256, digest);
    for (const changed of [
      { candidate: { ...receipt, sourceCommit: 'e'.repeat(40) } },
      { bytes: Buffer.from('Fictional substituted archive.') },
      { host: { ...provenance, image: 'ghcr.io/ashleyhollis/openclaw:mutable' } },
      { host: { ...provenance, hostVersion: '2026.9.5' } },
      { host: { ...provenance, sourceCommit: 'e'.repeat(40), receipt: { ...provenance.receipt, commit: 'e'.repeat(40) } } }
    ]) {
      assert.equal((await run(changed)).status, 1);
      assert.equal(await readFile(output, 'utf8'), '');
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
