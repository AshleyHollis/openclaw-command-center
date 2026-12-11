import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFile, readFile } from 'node:fs/promises';
import path from 'node:path';
import { selectedScaleMeasurement } from './validate-scale-qualification-log.mjs';
import { readFrozenReleasePerformanceBaseline } from '../src/performance-baseline.mjs';

const [candidate] = process.argv.slice(2);
assert.ok(candidate && process.argv.length === 3, 'Provide the downloaded candidate directory');
const { HOST_PROVENANCE, GITHUB_SHA, GITHUB_RUN_ID, GITHUB_OUTPUT } = process.env;
assert.match(GITHUB_SHA ?? '', /^[a-f0-9]{40}$/u);
assert.match(GITHUB_RUN_ID ?? '', /^[0-9]+$/u);
assert.ok(GITHUB_OUTPUT, 'The qualification launcher needs its workflow output file');

const { schemaVersion, image, sourceCommit, hostVersion, receipt: hostReceipt } = JSON.parse(HOST_PROVENANCE);
assert.equal(schemaVersion, 1);
assert.match(image ?? '', /^ghcr\.io\/ashleyhollis\/openclaw@sha256:[a-f0-9]{64}$/u);
assert.equal(sourceCommit, hostReceipt?.commit);
const pluginReceipt = JSON.parse(await readFile(path.join(candidate, 'receipt.json'), 'utf8'));
assert.equal(pluginReceipt.kind, 'command-center-plugin-artifact');
assert.equal(pluginReceipt.pluginId, 'command-center');
assert.equal(pluginReceipt.sourceCommit, GITHUB_SHA);
const archive = await readFile(path.join(candidate, 'command-center.tgz'));
const archiveSha256 = createHash('sha256').update(archive).digest('hex');
assert.equal(archiveSha256, pluginReceipt.archive.sha256);
assert.equal(archive.length, pluginReceipt.archive.sizeBytes);
const baseline = readFrozenReleasePerformanceBaseline(await readFile(new URL(
  '../test/fixtures/release-performance-baseline.native-workspace.v3.json', import.meta.url), 'utf8'));
const selection = {
  sourceCommit: GITHUB_SHA, workflowRun: GITHUB_RUN_ID, hostImage: image,
  hostVersion, hostReceipt, buildDigest: pluginReceipt.buildDigest
};
const measurement = selectedScaleMeasurement({ ...selection, baseline });
await appendFile(GITHUB_OUTPUT, [
  'selection=' + JSON.stringify(selection),
  'measurement=' + JSON.stringify(measurement),
  'archive_sha256=' + archiveSha256,
  ''
].join('\n'));
