import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { readAttachmentRestoreProof } from '../src/documents/verified-attachment-restore.mjs';

const digest = value => `sha256:${createHash('sha256').update(value).digest('hex')}`;

function entry(name, ino) {
  const identity = { version: 2, ino, birthtimeMs: 1700000000000 };
  return { attachmentDigest: digest(name), operationPairDigest: digest(name + ' receipt'),
    workspacePath: `Fictional Notes/Documents/${name}.txt`, restoredWorkspace: identity,
    restoredFile: identity, restoredChain: [identity, identity] };
}

test('reads a digest-pinned batch by exact operation pair and refuses ambiguous or untrusted proof', { skip: process.platform !== 'linux' }, async () => {
  const scratch = await mkdtemp(path.join(tmpdir(), 'cc-attachment-proof-'));
  const file = path.join(scratch, 'proof.json');
  try {
    assert.equal(readAttachmentRestoreProof({}), null);
    const a = entry('first', 101);
    const b = entry('second', 102);
    const batch = { schemaVersion: 1, purpose: 'command-center-attachment-restore',
      backupManifestSha256: digest('manifest'), captureSha256: digest('capture'), documents: [a, b] };
    const configure = async value => {
      const body = JSON.stringify(value);
      await writeFile(file, body, { mode: 0o600 });
      return { file, expected: digest(body) };
    };
    const config = await configure(batch);
    const verified = readAttachmentRestoreProof(config);
    assert.deepEqual(verified.get(a.operationPairDigest), a);
    assert.deepEqual(verified.get(b.operationPairDigest), b);
    assert.equal(verified.get(digest('different operation')), undefined);
    assert.throws(() => readAttachmentRestoreProof({ ...config, expected: digest('other') }), { code: 'conflict' });
    assert.throws(() => readAttachmentRestoreProof({ file }), { code: 'conflict' });
    for (const second of [
      { ...b, operationPairDigest: a.operationPairDigest },
      { ...b, workspacePath: a.workspacePath },
      { ...b, workspacePath: 'Fictional Notes/../substitute.txt' },
      { ...b, restoredFile: { version: 2, ino: 0, birthtimeMs: 1700000000000 } },
    ]) {
      const invalid = await configure({ ...batch, documents: [a, second] });
      assert.throws(() => readAttachmentRestoreProof(invalid), { code: 'conflict' });
    }
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});
