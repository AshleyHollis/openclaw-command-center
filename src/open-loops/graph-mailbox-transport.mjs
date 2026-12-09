import { open } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { SourceServiceError } from '../sources/errors.mjs';

export const mailboxGraphRoot = 'https://graph.microsoft.com/v1.0/';
export const boundedGraphText = (value, size) => typeof value === 'string' && value.length > 0 && value.length <= size && value === value.trim();
export const graphResourceId = (value, size) => boundedGraphText(value, size) && /^[a-zA-Z0-9_+=\/-]+$/u.test(value);
export const unavailableGraphMailbox = () => { throw new SourceServiceError('unavailable', 'The configured Outlook mailbox is unavailable.'); };

async function readAccessToken(filename) {
  if (typeof filename !== 'string' || !isAbsolute(filename)) return unavailableGraphMailbox();
  const file = await open(filename, 'r');
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size < 1 || stat.size > 8192) return unavailableGraphMailbox();
    const buffer = Buffer.alloc(8193);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    const credential = buffer.subarray(0, bytesRead).toString('utf8').trim();
    if (bytesRead > 8192 || !/^[a-zA-Z0-9._~+/=-]+$/u.test(credential)) return unavailableGraphMailbox();
    return credential;
  } finally { await file.close(); }
}

async function boundedBody(response, limit) {
  if (!response.body) return unavailableGraphMailbox();
  const reader = response.body.getReader();
  const buffers = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > limit) {
        await reader.cancel();
        return unavailableGraphMailbox();
      }
      buffers.push(value);
    }
    return Buffer.concat(buffers, size);
  } finally { reader.releaseLock(); }
}

export function createGraphMailboxTransport({ fetchGraph = globalThis.fetch, loadAccessToken = readAccessToken } = {}) {
  async function request(url, credential, signal, { body, byteLimit } = {}) {
    if (url.origin !== 'https://graph.microsoft.com' || !url.pathname.startsWith('/v1.0/')) return unavailableGraphMailbox();
    try {
      const response = await fetchGraph(url, {
        method: body ? 'POST' : 'GET', redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)].filter(Boolean)),
        headers: { authorization: `Bearer ${credential}`, accept: byteLimit === undefined ? 'application/json' : '*/*',
          prefer: 'IdType="ImmutableId", outlook.body-content-type="text"', ...(body ? { 'content-type': 'application/json' } : {}) },
        ...(body ? { body } : {})
      });
      if (body) {
        if (response.status !== 202) return unavailableGraphMailbox();
        return undefined;
      }
      if (response.status === 404) return null;
      if (!response.ok) return unavailableGraphMailbox();
      if (byteLimit !== undefined) return await boundedBody(response, byteLimit);
      const data = await boundedBody(response, 512 * 1024);
      return JSON.parse(data.toString('utf8'));
    } catch {
      signal?.throwIfAborted();
      return unavailableGraphMailbox();
    }
  }
  return {
    async mailbox(binding, { current, signal }) {
      current();
      signal?.throwIfAborted();
      let credential;
      try { credential = await loadAccessToken(binding.accessTokenFile); } catch { return unavailableGraphMailbox(); }
      if (!boundedGraphText(credential, 8192) || /[\r\n]/u.test(credential)) return unavailableGraphMailbox();
      current();
      const me = await request(new URL('me?$select=id', mailboxGraphRoot), credential, signal);
      current();
      if (me?.id !== binding.mailboxId) {
        throw new SourceServiceError('unauthenticated', 'The Outlook credential belongs to a different mailbox.');
      }
      return {
        get(url) { current(); return request(url, credential, signal); },
        getBytes(url, byteLimit) { current(); return request(url, credential, signal, { byteLimit }); },
        send(body) { current(); return request(new URL('me/sendMail', mailboxGraphRoot), credential, signal, { body: JSON.stringify(body) }); }
      };
    }
  };
}
