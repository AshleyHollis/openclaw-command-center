import { createHash } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { readMessengerHistorySource } from './messenger-history-source.mjs';
import { readPreservedSourceFile } from './preservation-bundle.mjs';

const manifestName = 'messenger-history.json';
export const messengerArchiveThreadLimit = 1_024;
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const isDigest = value => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
const fail = (code = 'messenger-history-source-unavailable') => { throw Object.assign(new Error(code), { code }); };
const identity = (file, details) => {
  if (!details.isFile() || path.resolve(realpathSync(file)) !== file) fail();
  return [details.dev, details.ino, details.size, details.mtimeNs, details.ctimeNs, details.mode].join('/');
};

export async function openMessengerHistoryCollection({ root, expectedManifestSha256 } = {}) {
  try {
    if (!isDigest(expectedManifestSha256) || typeof root !== 'string' || !path.isAbsolute(root)) fail('messenger-history-source-invalid');
    root = path.resolve(root);
    const filename = path.join(root, manifestName);
    const expected = identity(filename, lstatSync(filename, { bigint: true }));
    function assertCurrent() {
      try {
        if (identity(filename, lstatSync(filename, { bigint: true })) !== expected) fail('messenger-history-source-changed');
      } catch { fail('messenger-history-source-changed'); }
    }
    const bytes = await readPreservedSourceFile(root, manifestName, 1024 * 1024);
    if (digest(bytes) !== expectedManifestSha256) fail('messenger-history-source-changed');
    assertCurrent();
    const manifest = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (manifest?.schemaVersion === 1) {
      const selection = await readMessengerHistorySource({ root, expectedManifestSha256 });
      return { archive: false, manifests: [expectedManifestSha256], assertCurrent, async open(sha256) {
        if (sha256 !== expectedManifestSha256) fail('messenger-history-source-unavailable');
        assertCurrent();
        return selection;
      } };
    }
    if (manifest?.schemaVersion !== 2 || Object.keys(manifest).sort().join(',') !== 'schemaVersion,threads'
      || !Array.isArray(manifest.threads) || !manifest.threads.length || manifest.threads.length > messengerArchiveThreadLimit) fail('messenger-history-source-invalid');
    const selections = new Map();
    const paths = new Set();
    for (const item of manifest.threads) {
      if (!item || Object.keys(item).sort().join(',') !== 'path,root,sha256' || !isDigest(item.sha256)
        || !['accounts', 'encrypted'].includes(item.root) || typeof item.path !== 'string'
        || !/^manifests\/[a-f0-9]{64}\.json$/u.test(item.path)) fail('messenger-history-source-invalid');
      const location = item.root + '/' + item.path;
      if (selections.has(item.sha256) || paths.has(location)) fail('messenger-history-source-invalid');
      selections.set(item.sha256, item);
      paths.add(location);
    }
    return { archive: true, manifests: [...selections.keys()], assertCurrent, async open(sha256, options) {
      assertCurrent();
      const item = selections.get(sha256);
      if (!item) fail();
      const selection = await readMessengerHistorySource({ root: path.join(root, item.root), expectedManifestSha256: sha256 },
        { archiveThread: true, manifestPath: item.path, ...options });
      assertCurrent();
      return selection;
    } };
  } catch (error) {
    if (typeof error?.code === 'string' && error.code.startsWith('messenger-history-')) throw error;
    fail();
  }
}
