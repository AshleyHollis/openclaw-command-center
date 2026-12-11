import { createHash } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { readPreservedSourceFile } from '../migration/preservation-bundle.mjs';
import { sourceError } from './errors.mjs';

const filename = 'sms-history.json';
const maxBytes = 2 * 1024 * 1024;
const maxMessageBytes = 64 * 1024;
const providerPageLimit = 200;
const maxProviderPages = 4;
export const maxRetainedSmsRows = providerPageLimit * maxProviderPages;
const identityFields = ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs', 'mode'];
const hash = value => createHash('sha256').update(value).digest('hex');
const hashFields = values => hash(JSON.stringify(values));
export const isSmsDigest = value => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
const positive = value => Number.isSafeInteger(value) && value > 0;
const timestamp = value => positive(value) && value <= 253402300799999;
const unavailable = () => sourceError('capability-unavailable', 'The approved SMS snapshot is unavailable.');

function witness(file) {
  const stat = lstatSync(file, { bigint: true });
  if (!stat.isFile() || path.resolve(realpathSync(file)) !== file) throw unavailable();
  return identityFields.map(field => stat[field]).join('/');
}

function readProviderPages(data) {
  const pages = data.schemaVersion === 1 ? [{ query: data.query, payload: data.payload }] : data.pages;
  if (![1, 2].includes(data.schemaVersion) || !Array.isArray(pages) || pages.length < 1 || pages.length > maxProviderPages
    || data.schemaVersion === 2 && Object.keys(data).some(key => !['schemaVersion', 'accountScope', 'pages'].includes(key))) throw unavailable();
  let previous;
  for (const page of pages) {
    if (!page || typeof page !== 'object' || Array.isArray(page) || Object.keys(page).some(key => !['query', 'payload'].includes(key))) throw unavailable();
    const { query, payload } = page;
    if (!timestamp(query?.startTime) || !timestamp(query?.endTime) || query.startTime > query.endTime
      || !positive(query.limit) || query.limit > providerPageLimit || !Number.isSafeInteger(query.offset) || query.offset < 0
      || Object.keys(query).some(key => !['startTime', 'endTime', 'limit', 'offset'].includes(key))
      || payload?.ok !== true || !Array.isArray(payload.messages) || payload.count !== payload.messages.length
      || payload.count > query.limit || (payload.mmsRequested ?? false) !== false || (payload.mmsIncluded ?? false) !== false) throw unavailable();
    if (previous && (query.startTime !== previous.query.startTime || query.endTime !== previous.query.endTime
      || query.limit !== previous.query.limit || previous.payload.count !== previous.query.limit
      || query.offset !== previous.query.offset + previous.payload.count)) throw unavailable();
    previous = page;
  }
  return pages;
}

// Config pins private, operator-retained Android sms.search pages. This
// reader never calls the handset or expands the scope of the original query.
export async function readEntitySmsSnapshot(config) {
  try {
    if (typeof config?.root !== 'string' || !path.isAbsolute(config.root) || !isSmsDigest(config.expectedSha256)) throw unavailable();
    const root = path.resolve(config.root);
    const file = path.join(root, filename);
    const before = witness(file);
    const assertCurrent = () => {
      try {
        if (before === witness(file)) return;
      } catch { /* The source may have been withdrawn. */ }
      throw unavailable();
    };
    const bytes = await readPreservedSourceFile(root, filename, maxBytes);
    if (hash(bytes) !== config.expectedSha256) throw unavailable();
    assertCurrent();
    const data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    const { accountScope } = data;
    if (typeof accountScope !== 'string' || !/^[a-zA-Z0-9_-]{1,120}$/u.test(accountScope)) throw unavailable();
    const pages = readProviderPages(data);
    const { query } = pages[0];
    const rows = pages.flatMap(page => page.payload.messages);
    const sourceId = hashFields(['android-sms-v1', accountScope]);
    const providerMessageIds = new Map();
    const messages = new Map();
    for (const row of rows) {
      const { id, threadId, address, date, dateSent, type, body, transportType } = row;
      if (!positive(id)) throw unavailable();
      const providerRowKey = hashFields([sourceId, id]);
      if (providerMessageIds.has(providerRowKey) || !Number.isSafeInteger(threadId) || threadId < 0 || !timestamp(date)
        || date < query.startTime || date > query.endTime || !(dateSent === 0 || timestamp(dateSent))
        || !Number.isInteger(type) || type < 0 || type > 6 || (transportType !== undefined && transportType !== 'sms')
        || !(address === null || typeof address === 'string' && Buffer.byteLength(address) <= 512)
        || !(body === null || typeof body === 'string' && Buffer.byteLength(body) <= maxMessageBytes)) throw unavailable();
      const messageId = hashFields([sourceId, id, date, type]);
      providerMessageIds.set(providerRowKey, messageId);
      if (type !== 1 && type !== 2) continue;
      const messageRevision = hashFields([messageId, threadId, address, dateSent, body]);
      messages.set(messageId, Object.freeze({
        sourceId, messageId, messageRevision, providerRowKey, direction: type === 1 ? 'received' : 'sent',
        date: new Date(date).toISOString().slice(0, 10), timestamp: date, address, body
      }));
    }
    return { sourceId, snapshotRevision: config.expectedSha256, assertCurrent, messages, providerMessageIds, window: Object.freeze({
      startTime: query.startTime, endTime: query.endTime, offset: query.offset,
      limit: query.limit, count: messages.size, skippedCount: rows.length - messages.size,
      pageLimitReached: pages.at(-1).payload.count === query.limit
    }) };
  } catch { throw unavailable(); }
}
