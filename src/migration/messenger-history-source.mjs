import { createHash } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { readPreservedSourceFile } from './preservation-bundle.mjs';

export const MESSENGER_HISTORY_KIND = 'messenger-export-v1';
export const messengerThreadLimit = 2000;
const maxParts = 8;
const maxPartBytes = 256 * 1024;
const maxMediaBytes = 8 * 1024 * 1024;
const manifestName = 'messenger-history.json';
const fileIdentityFields = ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs', 'mode'];
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const isHash = value => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
const isText = (value, limit) => typeof value === 'string' && value.trim() && value.length <= limit && !/[\x00-\x1f]/u.test(value);
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const decode = bytes => JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
const fail = (code = 'messenger-history-source-unavailable') => { throw Object.assign(new Error(code), { code }); };

function snapshot(root, relative) {
  const file = path.join(root, relative);
  try {
    const details = lstatSync(file, { bigint: true });
    if (!details.isFile() || path.resolve(realpathSync(file)) !== file) fail();
    return fileIdentityFields.map(field => details[field]).join('/');
  } catch { fail(); }
}

function fileBinding(value, suffix) {
  if (!object(value) || Object.keys(value).sort().join(',') !== 'path,sha256'
    || !isText(value.path, 240) || /[\\:]/u.test(value.path)
    || value.path.split('/').some(part => !part || part === '.' || part === '..')
    || value.path === manifestName || !isHash(value.sha256) || (suffix && !value.path.endsWith(suffix))) fail('messenger-history-source-invalid');
  return value;
}

function mediaReferences(row, format) {
  const fields = format === 'accounts-center' ? ['photos', 'videos', 'audio_files', 'files', 'gifs'] : ['media'];
  return fields.flatMap(field => {
    const items = row[field] ?? [];
    if (!Array.isArray(items)) fail('messenger-history-source-invalid');
    return items.flatMap(item => {
      if (!object(item)) fail('messenger-history-source-invalid');
      const uri = item.uri;
      return isText(uri, 240) ? [uri] : [];
    });
  });
}

// A digest-pinned selection of one thread. Raw export parts stay with the source.
// The snapshot is revalidated before disclosure and at the owner commit fence.
export async function readMessengerHistorySource({ root, expectedManifestSha256 } = {}) {
  try {
    if (!isHash(expectedManifestSha256) || typeof root !== 'string' || !path.isAbsolute(root)) fail('messenger-history-source-invalid');
    root = path.resolve(root);
    const snapshots = new Map();
    async function bind(relative, digest, limit) {
      const before = snapshot(root, relative);
      const bytes = await readPreservedSourceFile(root, relative, limit);
      if (hash(bytes) !== digest || before !== snapshot(root, relative)) fail('messenger-history-source-changed');
      snapshots.set(relative, before);
      return bytes;
    }
    const manifest = decode(await bind(manifestName, expectedManifestSha256, 64 * 1024));
    if (!object(manifest) || Object.keys(manifest).sort().join(',') !== 'format,media,parts,schemaVersion,snapshotSha256,threadKey'
      || manifest.schemaVersion !== 1 || !['accounts-center', 'encrypted'].includes(manifest.format)
      || !isHash(manifest.snapshotSha256) || !isText(manifest.threadKey, 240)
      || !Array.isArray(manifest.parts) || !manifest.parts.length || manifest.parts.length > maxParts
      || (manifest.format === 'encrypted' && manifest.parts.length !== 1)
      || !Array.isArray(manifest.media) || manifest.media.length > 128) fail('messenger-history-source-invalid');
    const format = manifest.format;
    const accounts = format === 'accounts-center';
    // The original part names retain their literal export locators. In the
    // encrypted shape the selected JSON member is the only thread locator.
    const used = new Set([manifestName]);
    function unique(binding, suffix) {
      const file = fileBinding(binding, suffix);
      const identity = process.platform === 'win32' ? file.path.toLowerCase() : file.path;
      if (used.has(identity)) fail('messenger-history-source-invalid');
      used.add(identity);
      return file;
    }
    const media = new Map(manifest.media.map(item => {
      if (!object(item)) fail('messenger-history-source-invalid');
      const { bytes, ...binding } = item;
      if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > maxMediaBytes) fail('messenger-history-source-invalid');
      const file = unique(binding);
      return [file.path, { ...file, bytes }];
    }));
    if ([...media.values()].reduce((bytes, file) => bytes + file.bytes, 0) > 16 * 1024 * 1024) fail('messenger-history-source-invalid');
    const mediaSnapshots = new Map();
    for (const file of media.values()) {
      try {
        const before = snapshot(root, file.path);
        const bytes = await readPreservedSourceFile(root, file.path, file.bytes);
        if (snapshot(root, file.path) === before && bytes.length === file.bytes && hash(bytes) === file.sha256) {
          mediaSnapshots.set(file.path, before);
        }
      } catch { /* Missing or changed media remains an unavailable original reference. */ }
    }
    const rows = [];
    let title;
    for (const item of manifest.parts) {
      const file = unique(item, '.json');
      const part = decode(await bind(file.path, file.sha256, maxPartBytes));
      if (!object(part) || !Array.isArray(part.participants) || !Array.isArray(part.messages)
        || (accounts ? part.thread_path !== manifest.threadKey : file.path !== manifest.threadKey)) fail('messenger-history-source-invalid');
      const participants = part.participants.map(person => accounts ? person?.name : person);
      if (participants.length > 100 || participants.some(name => !isText(name, 200))) fail('messenger-history-source-invalid');
      const partTitle = accounts ? part.title : part.threadName;
      if (!isText(partTitle, 200) || (title !== undefined && title !== partTitle)
        || rows.length + part.messages.length > messengerThreadLimit) fail('messenger-history-source-invalid');
      title = partTitle;
      for (const [ordinal, row] of part.messages.entries()) {
        if (!object(row) || Buffer.byteLength(JSON.stringify(row)) > 32 * 1024) fail('messenger-history-source-invalid');
        const author = accounts ? row.sender_name : row.senderName;
        const time = accounts ? row.timestamp_ms : row.timestamp;
        const text = accounts ? row.content : row.text;
        if (!isText(author, 200) || !Number.isSafeInteger(time) || time <= 0 || time > 253402300799999
          || (text !== undefined && typeof text !== 'string')) fail('messenger-history-source-invalid');
        const refs = [...new Set(mediaReferences(row, format))];
        const provenance = { schemaVersion: 1, disposition: 'historical', format, snapshotSha256: manifest.snapshotSha256,
          threadKey: manifest.threadKey, member: file.path, memberSha256: file.sha256, ordinal, participants,
          original: row, attachmentReferences: refs };
        rows.push({ time, text: text ?? '', author, provenance });
      }
    }
    rows.sort((a, b) => a.time - b.time);
    const entries = [];
    const originals = new Map();
    for (const { time, text, author, provenance } of rows) {
      const key = hash(JSON.stringify([MESSENGER_HISTORY_KIND, provenance.snapshotSha256, provenance.member, provenance.ordinal]));
      const eventId = 'cc-messenger-history-' + key;
      const idempotencyKey = 'command-center:messenger-history:v1:' + key;
      // Keep original bytes behind the source reader, including after revocation.
      entries.push({ eventId, parentId: entries.at(-1)?.eventId ?? null, idempotencyKey,
        message: { role: 'user', content: 'Preserved history reference', timestamp: 946684800000 + entries.length, idempotencyKey } });
      originals.set(eventId, { role: 'user', content: text, timestamp: time,
        __openclaw: { senderName: author, importedMessengerHistoryV1: provenance } });
    }
    function assertCurrent() {
      for (const [file, expected] of snapshots) {
        if (snapshot(root, file) !== expected) fail('messenger-history-source-changed');
      }
    }
    assertCurrent();
    // All included media is individually verified, only when the selected
    // message references it. A manifest reference alone never supplies bytes.
    async function readMedia(uri) {
      const file = media.get(uri);
      if (!file) return null;
      try {
        assertCurrent();
        const before = snapshot(root, file.path);
        const bytes = await readPreservedSourceFile(root, file.path, maxMediaBytes);
        if (bytes.length !== file.bytes || hash(bytes) !== file.sha256 || snapshot(root, file.path) !== before) return null;
        assertCurrent();
        return { bytes, assertCurrent() {
          if (snapshot(root, file.path) !== before) fail('history-attachment-unavailable');
        } };
      } catch { return null; }
    }
    const source = { sourceKind: MESSENGER_HISTORY_KIND, sourceManifestSha256: expectedManifestSha256,
      sourceSnapshotSha256: manifest.snapshotSha256, sourceThreadId: manifest.threadKey, sourceDigest: hash(JSON.stringify(entries)), expectedCount: entries.length,
      entries, title };
    function describeMedia(uri) {
      const file = media.get(uri);
      if (!file) return null;
      try { return snapshot(root, file.path) === mediaSnapshots.get(uri) ? file : null; }
      catch { return null; }
    }
    function original(eventId) {
      assertCurrent();
      const message = originals.get(eventId);
      if (!message) fail('messenger-history-source-changed');
      return structuredClone(message);
    }
    return { source, assertCurrent, readMedia, describeMedia, original };
  } catch (error) {
    if (typeof error?.code === 'string' && error.code.startsWith('messenger-history-')) throw error;
    fail();
  }
}
