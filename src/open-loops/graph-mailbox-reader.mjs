import { open } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { validatedOutlookWebLink } from '../native-ui/outlook-web-link.mjs';
import { SourceServiceError } from '../sources/errors.mjs';
import { normalizeProducerIntakeScope } from './producer-intake-plan.mjs';

const graph = 'https://graph.microsoft.com/v1.0/';
const fields = 'id,changeKey,parentFolderId,receivedDateTime,lastModifiedDateTime,subject,from,webLink';
const maxResponseBytes = 512 * 1024;
const allow = (value, size) => typeof value === 'string' && value.length > 0 && value.length <= size && value === value.trim();
const opaque = (value, size) => allow(value, size) && /^[a-zA-Z0-9_+=\/-]+$/u.test(value);
const fail = (code, message) => { throw new SourceServiceError(code, message); };
const unavailable = () => fail('unavailable', 'The configured Outlook mailbox could not be read.');

async function readAccessToken(filename) {
  if (typeof filename !== 'string' || !isAbsolute(filename)) return unavailable();
  const file = await open(filename, 'r');
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size < 1 || stat.size > 8192) return unavailable();
    const buffer = Buffer.alloc(8193);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    const credential = buffer.subarray(0, bytesRead).toString('utf8').trim();
    if (bytesRead > 8192 || !/^[a-zA-Z0-9._~+/=-]+$/u.test(credential)) return unavailable();
    return credential;
  } finally { await file.close(); }
}

async function boundedJson(response) {
  if (!response.body) return unavailable();
  const reader = response.body.getReader();
  const buffers = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > maxResponseBytes) {
        await reader.cancel();
        return unavailable();
      }
      buffers.push(value);
    }
    return JSON.parse(Buffer.concat(buffers).toString('utf8'));
  } finally { reader.releaseLock(); }
}

export function parseGraphMailboxSelection(input) {
  try {
    const scope = normalizeProducerIntakeScope(input);
    if (scope.folders.length !== 1 || !opaque(scope.folders[0], 200) || scope.maxMessages > 25 ||
        Date.parse(scope.beforeUtc) - Date.parse(scope.sinceUtc) > 31 * 86_400_000) throw new Error();
    return scope;
  } catch {
    return fail('invalid-request', 'Choose one mailbox folder, up to 25 messages and a date window of at most 31 days.');
  }
}

function project(message, scope, expected) {
  if (!message || !opaque(message.id, 500) || !allow(message.changeKey, 300) ||
      !scope.folders.includes(message.parentFolderId)) return null;
  const when = Date.parse(message.receivedDateTime);
  const versionTime = Date.parse(message.lastModifiedDateTime);
  if (!Number.isFinite(when) || !Number.isFinite(versionTime) ||
      when < Date.parse(scope.sinceUtc) || when >= Date.parse(scope.beforeUtc)) return null;
  if (expected && (message.id !== expected.externalId || message.changeKey !== expected.version)) {
    fail('conflict', 'The selected Outlook message changed. Search the folder again.');
  }
  let webLink;
  try { webLink = validatedOutlookWebLink(message.webLink); } catch { /* Outlook did not provide a usable link. */ }
  const summary = typeof message.subject === 'string' && message.subject.trim() ? message.subject.trim().slice(0, 300) : 'Message without a subject';
  const address = message.from?.emailAddress;
  const sender = typeof address?.address === 'string' ? address.address.slice(0, 300) : '';
  return {
    system: 'microsoft-graph', accountBinding: scope.accountBinding, folder: message.parentFolderId,
    externalId: message.id, version: message.changeKey, occurredAt: new Date(when).toISOString(),
    observedAt: new Date(versionTime).toISOString(), summary, sender, ...(webLink ? { webLink } : {}),
    ...(expected ? { excerpt: message.body?.contentType?.toLowerCase() === 'text' && typeof message.body.content === 'string'
      ? message.body.content.trim().slice(0, 3000) : '' } : {})
  };
}

/** Read only the configured account using a separately managed delegated credential. */
export function createGraphMailboxReader({ fetchGraph = globalThis.fetch, loadAccessToken = readAccessToken } = {}) {
  async function request(url, credential, signal) {
    let response;
    try {
      response = await fetchGraph(url, {
        method: 'GET', redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)].filter(Boolean)),
        headers: { authorization: `Bearer ${credential}`, accept: 'application/json',
          prefer: 'IdType="ImmutableId", outlook.body-content-type="text"' }
      });
      if (response.status === 404) return null;
      if (!response.ok) return unavailable();
      return await boundedJson(response);
    } catch {
      signal?.throwIfAborted();
      return unavailable();
    }
  }

  async function read(binding, scope, current, signal, get) {
    current();
    signal?.throwIfAborted();
    if (binding.id !== scope.accountBinding || !scope.folders.every(id => binding.folders.some(folder => folder.id === id))) {
      fail('unauthenticated', 'The selected Outlook folder is outside the mailbox grant.');
    }
    let credential;
    try { credential = await loadAccessToken(binding.accessTokenFile); } catch { return unavailable(); }
    if (!allow(credential, 8192) || /[\r\n]/u.test(credential)) return unavailable();
    current();
    const me = await request(new URL('me?$select=id', graph), credential, signal);
    current();
    if (me?.id !== binding.mailboxId) fail('unauthenticated', 'The Outlook credential belongs to a different mailbox.');
    const value = await get(credential);
    current();
    signal?.throwIfAborted();
    return value;
  }

  return {
    list(binding, input, { current, signal }) {
      const scope = parseGraphMailboxSelection(input);
      return read(binding, scope, current, signal, async credential => {
        const url = new URL(`me/mailFolders/${encodeURIComponent(scope.folders[0])}/messages`, graph);
        url.search = new URLSearchParams({ '$select': fields, '$top': String(scope.maxMessages), '$orderby': 'receivedDateTime desc',
          '$filter': `receivedDateTime ge ${scope.sinceUtc} and receivedDateTime lt ${scope.beforeUtc}` });
        const data = await request(url, credential, signal);
        if (!Array.isArray(data?.value)) return unavailable();
        return { messages: data.value.slice(0, scope.maxMessages).map(message => project(message, scope)).filter(Boolean),
          hasMore: typeof data['@odata.nextLink'] === 'string' || data.value.length > scope.maxMessages };
      });
    },
    readExact(binding, input, message, { current, signal }) {
      const scope = parseGraphMailboxSelection(input);
      if (!opaque(message?.externalId, 500) || !allow(message?.version, 300)) fail('invalid-request', 'Select an exact Outlook message and version.');
      return read(binding, scope, current, signal, async credential => {
        const url = new URL(`me/mailFolders/${encodeURIComponent(scope.folders[0])}/messages/${encodeURIComponent(message.externalId)}`, graph);
        url.search = new URLSearchParams({ '$select': `${fields},body` });
        return project(await request(url, credential, signal), scope, message);
      });
    }
  };
}
