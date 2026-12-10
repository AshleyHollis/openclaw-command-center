import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parseHostDescriptor, pinnedHost, verifyHost } from '../src/host-harness.mjs';
import { packagedHostDigest } from '../src/packaged-host-integrity.mjs';

const { IMAGE, RUNNER_TEMP, COMMAND_CENTER_NATIVE_PACKAGE_SHA256 } = process.env;
assert.match(IMAGE ?? '', /^ghcr\.io\/ashleyhollis\/openclaw@sha256:[a-f0-9]{64}$/u);
assert.match(COMMAND_CENTER_NATIVE_PACKAGE_SHA256 ?? '', /^[a-f0-9]{64}$/u);
assert.ok(RUNNER_TEMP);

const host = path.join(RUNNER_TEMP, 'command-center-host');
const checkout = path.join(host, 'checkout');
const runtimeRoot = path.join(host, 'runtime');
const executable = 'node_modules/openclaw/openclaw.mjs';
const digest = bytes => 'sha256:' + createHash('sha256').update(bytes).digest('hex');
const contract = JSON.parse(await readFile(new URL('../src/runtime-capability.json', import.meta.url), 'utf8'));
const sourceDigest = (await readFile(path.join(RUNNER_TEMP, 'source-digest.txt'), 'utf8')).trim();
const receipt = {
  schemaVersion: 2,
  commit: pinnedHost.commit,
  sourceDigest,
  executableDigest: digest(await readFile(path.join(runtimeRoot, executable))),
  contractDigest: digest(JSON.stringify(contract)),
  packageDigest: pinnedHost.packageDigest,
  runtimeDigest: await packagedHostDigest(runtimeRoot)
};
const writeReceipt = (file, value) => writeFile(file, JSON.stringify(value, null, 2) + '\n', { mode: 0o400, flag: 'wx' });
await writeReceipt(path.join(host, 'receipt.json'), receipt);
await verifyHost(parseHostDescriptor(JSON.stringify({
  schemaVersion: 2, checkout, runtimeRoot, commit: pinnedHost.commit,
  command: { executable, args: pinnedHost.args }, integrity: receipt
})));

const output = path.join(RUNNER_TEMP, 'receipt');
await mkdir(output, { mode: 0o700 });
await writeReceipt(path.join(output, 'host-receipt.json'), receipt);
await writeReceipt(path.join(output, 'provenance.json'), {
  schemaVersion: 1, image: IMAGE, sourceCommit: pinnedHost.commit, hostVersion: pinnedHost.packageVersion, receipt
});
