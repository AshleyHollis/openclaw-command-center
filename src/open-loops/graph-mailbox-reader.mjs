import { revisionForBytes } from '../sources/reference.mjs';
import { validatedOutlookWebLink } from '../native-ui/outlook-web-link.mjs';
import { SourceServiceError } from '../sources/errors.mjs';
import { normalizeProducerIntakeScope } from './producer-intake-plan.mjs';

import { mailboxGraphRoot as graph, boundedGraphText as allow, graphResourceId as opaque,
  unavailableGraphMailbox as unavailable, createGraphMailboxTransport } from './graph-mailbox-transport.mjs';

const fields = 'id,changeKey,parentFolderId,receivedDateTime,lastModifiedDateTime,subject,from,webLink';
const fail = (code, message) => { throw new SourceServiceError(code, message); };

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
  const reply = expected && Array.isArray(message.internetMessageHeaders)
    ? message.internetMessageHeaders.find(header => header.name?.toLowerCase() === 'in-reply-to')?.value : undefined;
  return {
    system: 'microsoft-graph', accountBinding: scope.accountBinding, folder: message.parentFolderId,
    externalId: message.id, version: message.changeKey, occurredAt: new Date(when).toISOString(),
    observedAt: new Date(versionTime).toISOString(), summary, sender, ...(webLink ? { webLink } : {}),
    ...(allow(reply, 500) ? { inReplyTo: reply } : {}),
    ...(expected ? { excerpt: message.body?.contentType?.toLowerCase() === 'text' && typeof message.body.content === 'string'
      ? message.body.content.trim().slice(0, 3000) : '' } : {})
  };
}

/** Read only the configured account using a separately managed delegated credential. */
export function createGraphMailboxReader(options) {
  const transport = createGraphMailboxTransport(options);
  async function read(binding, scope, current, signal, get) {
    current();
    if (binding.id !== scope.accountBinding || !scope.folders.every(id => binding.folders.some(folder => folder.id === id))) {
      fail('unauthenticated', 'The selected Outlook folder is outside the mailbox grant.');
    }
    const mailbox = await transport.mailbox(binding, { current, signal });
    const result = await get(mailbox);
    current();
    signal?.throwIfAborted();
    return result;
  }

  return {
    list(binding, input, { current, signal }) {
      const scope = parseGraphMailboxSelection(input);
      return read(binding, scope, current, signal, async mailbox => {
        const url = new URL(`me/mailFolders/${encodeURIComponent(scope.folders[0])}/messages`, graph);
        url.search = new URLSearchParams({ '$select': fields, '$top': String(scope.maxMessages), '$orderby': 'receivedDateTime desc',
          '$filter': `receivedDateTime ge ${scope.sinceUtc} and receivedDateTime lt ${scope.beforeUtc}` });
        const data = await mailbox.get(url);
        if (!Array.isArray(data?.value)) return unavailable();
        return { messages: data.value.slice(0, scope.maxMessages).map(message => project(message, scope)).filter(Boolean),
          hasMore: typeof data['@odata.nextLink'] === 'string' || data.value.length > scope.maxMessages };
      });
    },
    readQuoteOriginal(binding, input, message, attachmentId, { current, signal }) {
      const scope = parseGraphMailboxSelection(input);
      const externalId = message?.externalId;
      const version = message?.version;
      if (!opaque(externalId, 500) || !allow(version, 300)) return unavailable();
      if (attachmentId !== null && !opaque(attachmentId, 300)) return unavailable();
      return read(binding, scope, current, signal, async mailbox => {
        const base = `me/mailFolders/${encodeURIComponent(scope.folders[0])}/messages/${encodeURIComponent(externalId)}`;
        async function exactJson(path, select) {
          const url = new URL(path, graph);
          url.search = new URLSearchParams({ '$select': select });
          const bytes = await mailbox.getBytes(url, 512 * 1024);
          current();
          if (!bytes) return unavailable();
          try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
          catch { return unavailable(); }
        }
        async function original() {
          const item = await exactJson(base, `${fields},isDraft,body,internetMessageHeaders`);
          const record = project(item, scope, { externalId, version });
          if (!record || item.isDraft !== false || !record.excerpt || !allow(record.sender, 300) ||
              record.sender !== item.from.emailAddress.address) return unavailable();
          return { ...record, text: item.body.content };
        }
        const email = await original();
        if (!attachmentId) return email;
        const path = `${base}/attachments/${encodeURIComponent(attachmentId)}`;
        const info = await exactJson(path, 'id,size,isInline');
        if (info?.id !== attachmentId || info.isInline !== false ||
            !['#microsoft.graph.fileAttachment', 'microsoft.graph.fileAttachment'].includes(info['@odata.type']) ||
            !Number.isSafeInteger(info.size) || info.size < 1 || info.size > 2 * 1024 * 1024) return unavailable();
        const bytes = await mailbox.getBytes(new URL(`${path}/$value`, graph), info.size);
        current();
        if (!bytes || bytes.length !== info.size) return unavailable();
        // A move, edit or loss of visibility during the attachment fetch invalidates this read.
        const verified = await original();
        if (verified.text !== email.text || verified.sender !== email.sender ||
            verified.occurredAt !== email.occurredAt) return unavailable();
        return { ...verified, attachment: { id: attachmentId, revision: revisionForBytes(bytes), bytes } };
      });
    },
    readExact(binding, input, message, { current, signal }) {
      const scope = parseGraphMailboxSelection(input);
      if (!opaque(message?.externalId, 500) || !allow(message?.version, 300)) fail('invalid-request', 'Select an exact Outlook message and version.');
      return read(binding, scope, current, signal, async mailbox => {
        const url = new URL(`me/mailFolders/${encodeURIComponent(scope.folders[0])}/messages/${encodeURIComponent(message.externalId)}`, graph);
        url.search = new URLSearchParams({ '$select': `${fields},body,internetMessageHeaders` });
        return project(await mailbox.get(url), scope, message);
      });
    }
  };
}
