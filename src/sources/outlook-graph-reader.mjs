import { open } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { isGraphReadId } from '../open-loops/email-reader-locator.mjs';
import { revisionForBytes } from './reference.mjs';

const graphRoot = 'https://graph.microsoft.com/v1.0';
const maxResponse = 384 * 1024;
const maxToken = 16 * 1024;
const maxFile = 16 * 1024 * 1024;
const jsonDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

async function loadAccessToken(filename) {
  const file = await open(filename, 'r');
  try {
    const details = await file.stat();
    if (!details.isFile() || details.size > maxToken) return null;
    const buffer = Buffer.alloc(maxToken + 1);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    const accessToken = buffer.subarray(0, bytesRead).toString('utf8').trim();
    return bytesRead <= maxToken && /^[A-Za-z0-9._~+/-]+=*$/u.test(accessToken) ? accessToken : null;
  } finally { await file.close(); }
}

async function readJson(response, limit) {
  if (!response.body) return null;
  const chunks = [];
  let length = 0;
  const stream = response.body.getReader();
  try {
    if (!response.ok) return null;
    while (true) {
      const { done, value } = await stream.read();
      if (done) return JSON.parse(jsonDecoder.decode(Buffer.concat(chunks, length)));
      length += value.byteLength;
      if (length > limit) return null;
      chunks.push(value);
    }
  } finally {
    await stream.cancel().catch(() => {});
    stream.releaseLock();
  }
}

export function createOutlookGraphReader(config, { request = fetch } = {}) {
  const { mailboxId, accessTokenFile } = config ?? {};
  if (!isGraphReadId(mailboxId) || typeof accessTokenFile !== 'string' || !isAbsolute(accessTokenFile)) return null;

  async function read(loc, { assertCurrent, signal }, suffix, limit = maxResponse) {
    const location = loc?.graph;
    if (loc?.status !== 'available' || location?.mailboxId !== mailboxId
      || !isGraphReadId(location.immutableMessageId)) return null;
    const accessToken = await loadAccessToken(accessTokenFile).catch(() => null);
    if (!accessToken) return null;
    if (!await assertCurrent()) return null;
    const deadline = AbortSignal.timeout(8_000);
    const target = `${graphRoot}/users/${encodeURIComponent(mailboxId)}/messages/${encodeURIComponent(location.immutableMessageId)}`;
    try {
      const response = await request(target + suffix, {
        method: 'GET',
        headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json',
          Prefer: 'IdType="ImmutableId", outlook.body-content-type="text"' },
        redirect: 'error',
        signal: signal ? AbortSignal.any([signal, deadline]) : deadline
      });
      return await readJson(response, limit);
    } catch { return null; }
  }

  function fileMetadata(file) {
    if (file?.['@odata.type'] !== '#microsoft.graph.fileAttachment' || !isGraphReadId(file.id)
      || typeof file.name !== 'string' || !file.name.trim() || file.name.length > 512 || /[\u0000-\u001f\u007f]/u.test(file.name)
      || !Number.isSafeInteger(file.size) || file.size < 1 || file.size > maxFile) return null;
    return { attachmentId: file.id, name: file.name, totalBytes: file.size };
  }

  return {
    async readMessage(locator, runtime) {
      const message = await read(locator, runtime, '?$select=id,isDraft,subject,sentDateTime,from,body');
      if (message?.id !== locator?.graph?.immutableMessageId || message?.isDraft !== false
        || typeof message.subject !== 'string' || typeof message.sentDateTime !== 'string'
        || !Number.isFinite(Date.parse(message.sentDateTime))
        || typeof message.body?.contentType !== 'string' || message.body.contentType.toLowerCase() !== 'text'
        || typeof message.body.content !== 'string') return null;
      const sentAt = new Date(message.sentDateTime).toISOString();
      const { sentDay } = locator.graph;
      if (sentDay && sentAt.slice(0, 10) !== sentDay) return null;
      const original = { status: 'available', subject: message.subject, sentAt, text: message.body.content };
      const from = message.from?.emailAddress;
      if (typeof from?.address === 'string' && from.address.length > 0 && from.address.length <= 320) {
        original.sender = { address: from.address,
          ...(typeof from.name === 'string' && from.name.trim() ? { label: from.name.trim().slice(0, 200) } : {}) };
      }
      return Buffer.byteLength(JSON.stringify(original)) <= 256 * 1024 ? original : null;
    },
    async listAttachments(locator, runtime) {
      const payload = await read(locator, runtime, '/attachments?$select=id,name,size&$top=50');
      if (!Array.isArray(payload?.value) || payload.value.length > 50) return null;
      return { files: payload.value.map(fileMetadata).filter(Boolean), complete: !payload['@odata.nextLink'] };
    },
    async readAttachment(locator, attachmentId, runtime) {
      if (!isGraphReadId(attachmentId)) return null;
      const file = await read(locator, runtime, '/attachments/' + encodeURIComponent(attachmentId),
        Math.ceil(maxFile / 3) * 4 + 32 * 1024);
      const metadata = fileMetadata(file);
      if (metadata?.attachmentId !== attachmentId || typeof file.contentBytes !== 'string'
        || file.contentBytes.length !== Math.ceil(metadata.totalBytes / 3) * 4) return null;
      const bytes = Buffer.from(file.contentBytes, 'base64');
      if (bytes.length !== metadata.totalBytes || bytes.toString('base64') !== file.contentBytes) return null;
      return { ...metadata, revision: revisionForBytes(bytes), bytes };
    }
  };
}
