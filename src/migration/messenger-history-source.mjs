import { createHash } from 'node:crypto';
import { constants, lstatSync, realpathSync } from 'node:fs';
import { open } from 'node:fs/promises';
import path from 'node:path';
import { readPreservedSourceFile } from './preservation-bundle.mjs';

export const MESSENGER_HISTORY_KIND = 'messenger-export-v1';
export const messengerThreadLimit = 20_000;
const maxParts = 8;
const maxPartBytes = 4 * 1024 * 1024;
const maxThreadBytes = 16 * 1024 * 1024;
export const maxMessengerMediaBytes = 64 * 1024 * 1024;
const manifestName = 'messenger-history.json';
const fileIdentityFields = ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs', 'mode'];
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const isHash = value => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
const isText = (value, limit) => typeof value === 'string' && value.trim() && value.length <= limit && !/[\x00-\x1f]/u.test(value);
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const decode = bytes => JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
const fail = (code = 'messenger-history-source-unavailable') => { throw Object.assign(new Error(code), { code }); };

function mediaPath(uri) {
  if (!isText(uri, 512) || /[\\:]/u.test(uri)) return null;
  const segments = uri.split('/');
  if (segments.some(segment => !segment || segment === '..')) return null;
  return segments.filter(segment => segment !== '.').join('/') || null;
}

function snapshot(root, relative, bytes) {
  const file = path.join(root, relative);
  try {
    const details = lstatSync(file, { bigint: true });
    if (!details.isFile() || path.resolve(realpathSync(file)) !== file || (bytes !== undefined && details.size !== BigInt(bytes))) fail();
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
  const fields = format === 'accounts-center' ? ['photos', 'videos', 'audio_files', 'files', 'gifs', 'sticker', 'stickers'] : ['media'];
  return fields.flatMap(field => {
    const items = row[field] ?? [];
    const references = Array.isArray(items) ? items : [items];
    return references.flatMap(item => {
      const uri = object(item) ? item.uri : undefined;
      return isText(uri, 512) ? [uri] : [];
    });
  });
}

// A digest-pinned selection of one thread. Raw export parts stay with the source.
// The snapshot is revalidated before disclosure and at the owner commit fence.
export async function readMessengerHistorySource({ root, expectedManifestSha256 } = {}, { archiveThread = false, manifestPath = manifestName, catalogOnly = false } = {}) {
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
    const manifest = decode(await bind(manifestPath, expectedManifestSha256, 1024 * 1024));
    if (!object(manifest) || Object.keys(manifest).sort().join(',') !== 'format,media,parts,schemaVersion,snapshotSha256,threadKey'
      || manifest.schemaVersion !== 1 || !['accounts-center', 'encrypted'].includes(manifest.format)
      || !isHash(manifest.snapshotSha256) || !isText(manifest.threadKey, 240)
      || !Array.isArray(manifest.parts) || !manifest.parts.length || manifest.parts.length > maxParts
      || (manifest.format === 'encrypted' && manifest.parts.length !== 1)
      || !Array.isArray(manifest.media) || manifest.media.length > 6_000) fail('messenger-history-source-invalid');
    const format = manifest.format;
    const accounts = format === 'accounts-center';
    // The original part names retain their literal export locators. In the
    // encrypted shape the selected JSON member is the only thread locator.
    const used = new Set([manifestPath]);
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
      if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > (archiveThread ? maxMessengerMediaBytes : 8 * 1024 * 1024)) fail('messenger-history-source-invalid');
      const file = unique(binding);
      return [file.path, { ...file, bytes }];
    }));
    if (!archiveThread && [...media.values()].reduce((size, file) => size + file.bytes, 0) > 16 * 1024 * 1024) fail('messenger-history-source-invalid');
    const mediaSnapshots = new Map();
    async function withMedia(file, operation) {
      const before = snapshot(root, file.path);
      const handle = await open(path.join(root, file.path), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      try {
        const assertMedia = () => {
          if (snapshot(root, file.path) !== before) fail('history-attachment-unavailable');
        };
        const details = await handle.stat({ bigint: true });
        if (fileIdentityFields.map(field => details[field]).join('/') !== before || details.size !== BigInt(file.bytes)) fail('history-attachment-unavailable');
        const value = await operation(handle, before);
        assertMedia();
        return { value, assertMedia };
      } finally { await handle.close(); }
    }
    async function prepareMedia(uris) {
      for (const uri of new Set(uris.map(mediaPath))) {
        const file = media.get(uri);
        if (!file || describeMedia(uri)) continue;
        try {
          await withMedia(file, async (handle, identity) => {
            const digest = createHash('sha256');
            for await (const chunk of handle.createReadStream({ autoClose: false })) digest.update(chunk);
            if (digest.digest('hex') === file.sha256) mediaSnapshots.set(file.path, identity);
          });
        } catch { /* Missing or changed media remains an unavailable original reference. */ }
      }
    }
    const rows = [];
    let sourceMessageCount = 0;
    let partBytes = 0;
    let title;
    for (const item of manifest.parts) {
      const file = unique(item, '.json');
      const raw = await bind(file.path, file.sha256, maxPartBytes);
      partBytes += raw.length;
      if (partBytes > maxThreadBytes) fail('messenger-history-source-invalid');
      const part = decode(raw);
      if (!object(part) || !Array.isArray(part.participants) || !Array.isArray(part.messages)
        || (accounts ? part.thread_path !== manifest.threadKey : file.path !== manifest.threadKey)) fail('messenger-history-source-invalid');
      const participants = part.participants.map(person => accounts ? person?.name : person);
      if (archiveThread
        ? participants.length > 512 || Buffer.byteLength(JSON.stringify(participants)) > 32 * 1024
        : participants.length > 100 || participants.some(name => !isText(name, 200))) fail('messenger-history-source-invalid');
      const partTitle = accounts ? part.title : part.threadName;
      sourceMessageCount += part.messages.length;
      if ((!archiveThread && (!isText(partTitle, 200) || (title !== undefined && title !== partTitle)))
        || sourceMessageCount > messengerThreadLimit) fail('messenger-history-source-invalid');
      title ??= isText(partTitle, 200) ? partTitle : 'Messenger thread';
      if (archiveThread && catalogOnly) continue;
      for (const [ordinal, row] of part.messages.entries()) {
        if (!object(row) || Buffer.byteLength(JSON.stringify(row)) > 32 * 1024) fail('messenger-history-source-invalid');
        const author = accounts ? row.sender_name : row.senderName;
        const time = accounts ? row.timestamp_ms : row.timestamp;
        const text = accounts ? row.content : row.text;
        if ((!archiveThread && !isText(author, 200)) || !Number.isSafeInteger(time) || time <= 0 || time > 253402300799999
          || (text !== undefined && !(archiveThread && text === null) && typeof text !== 'string')) fail('messenger-history-source-invalid');
        const refs = [...new Set(mediaReferences(row, format))];
        const provenance = { schemaVersion: 1, disposition: 'historical', format, snapshotSha256: manifest.snapshotSha256,
          threadKey: manifest.threadKey, member: file.path, memberSha256: file.sha256, ordinal, participants,
          original: row, attachmentReferences: refs };
        rows.push({ time, text: text ?? '', author: isText(author, 200) ? author : 'Sender unavailable', provenance });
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
      if (!archiveThread) entries.push({ eventId, parentId: entries.at(-1)?.eventId ?? null, idempotencyKey,
        message: { role: 'user', content: 'Preserved history reference', timestamp: 946684800000 + entries.length, idempotencyKey } });
      originals.set(eventId, { role: 'user', content: text, timestamp: time,
        __openclaw: { senderName: author, importedMessengerHistoryV1: provenance } });
    }
    if (archiveThread) {
      const key = hash(JSON.stringify(['messenger-thread-anchor-v1', manifest.snapshotSha256, manifest.threadKey, expectedManifestSha256]));
      const idempotencyKey = 'command-center:messenger-thread:v1:' + key;
      entries.push({ eventId: 'cc-messenger-thread-' + key, parentId: null, idempotencyKey,
        message: { role: 'user', content: 'Preserved history reference', timestamp: 946684800000, idempotencyKey } });
    }
    function assertCurrent() {
      for (const [file, expected] of snapshots) {
        if (snapshot(root, file) !== expected) fail('messenger-history-source-changed');
      }
    }
    assertCurrent();
    // All included media is individually verified, only when the selected
    // message references it. A manifest reference alone never supplies bytes.
    async function readMedia(uri, offset = 0, limit = maxMessengerMediaBytes) {
      await prepareMedia([uri]);
      const file = describeMedia(uri);
      if (!file || offset > file.bytes) return null;
      try {
        assertCurrent();
        const { value: bytes, assertMedia } = await withMedia(file, async (handle, identity) => {
          if (mediaSnapshots.get(file.path) !== identity) fail('history-attachment-unavailable');
          const buffer = Buffer.alloc(Math.min(limit, file.bytes - offset));
          let length = 0;
          while (length < buffer.length) {
            const { bytesRead } = await handle.read(buffer, length, buffer.length - length, offset + length);
            if (!bytesRead) fail('history-attachment-unavailable');
            length += bytesRead;
          }
          return buffer;
        });
        assertCurrent();
        return { bytes, assertCurrent: assertMedia };
      } catch { return null; }
    }
    const source = { sourceKind: MESSENGER_HISTORY_KIND, sourceManifestSha256: expectedManifestSha256,
      sourceSnapshotSha256: manifest.snapshotSha256, sourceThreadId: manifest.threadKey, sourceDigest: hash(JSON.stringify(entries)), expectedCount: entries.length,
      entries, title, ...(archiveThread ? { sourceMessageCount } : {}) };
    function describeMedia(uri, { verified = true } = {}) {
      const file = media.get(mediaPath(uri));
      if (!file) return null;
      try {
        const identity = snapshot(root, file.path, file.bytes);
        return !verified || identity === mediaSnapshots.get(file.path) ? file : null;
      }
      catch { return null; }
    }
    function original(eventId) {
      assertCurrent();
      const message = originals.get(eventId);
      if (!message) fail('messenger-history-source-changed');
      return structuredClone(message);
    }
    const originalIds = [...originals.keys()];
    return { source, assertCurrent, readMedia, describeMedia, prepareMedia, original,
      originalIds: (offset, limit) => originalIds.slice(offset, offset + limit),
      originalPosition: eventId => originalIds.indexOf(eventId) };
  } catch (error) {
    if (typeof error?.code === 'string' && error.code.startsWith('messenger-history-')) throw error;
    fail();
  }
}
