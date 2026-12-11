import { createHash } from 'node:crypto';
import { boundedGraphText, createGraphMailboxTransport, graphResourceId, mailboxGraphRoot } from './graph-mailbox-transport.mjs';
import { SourceServiceError } from '../sources/errors.mjs';
import { revisionForBytes } from '../sources/reference.mjs';
import { hasQuoteReference } from './supplier-outbound.mjs';

const provider = 'microsoft-graph';
const operationHeader = 'x-command-center-delivery';
const maxAttachmentBytes = 2 * 1024 * 1024;
const fileAttachment = '#microsoft.graph.fileAttachment';
const hash = input => createHash('sha256').update(JSON.stringify(input)).digest('hex');
const address = value => typeof value === 'string' ? value.toLowerCase() : '';
const textBody = value => typeof value === 'string' ? value.replace(/\r\n/gu, '\n') : null;
export const outlookMailboxGrantRevision = grant => hash([provider, grant.principalId, grant.id, grant.mailboxId]);
const canSendKind = draft => draft.provider === provider && draft.kind === 'supplier-email' &&
  draft.attachments.every(item => /^sha256:[a-f0-9]{64}$/u.test(item.revision) && !/[\/\\\x00-\x1f\x7f]/u.test(item.name));

function hasMarker(item, marker) {
  const headers = Array.isArray(item?.internetMessageHeaders) ? item.internetMessageHeaders.filter(header =>
    header?.name?.toLowerCase() === operationHeader) : [];
  return headers.length === 1 && headers[0].value === marker;
}

function sentProof(item, intent, marker) {
  const { draft } = intent;
  if (!graphResourceId(item?.id, 300) || !boundedGraphText(item.changeKey, 300) ||
      !boundedGraphText(item.internetMessageId, 500) || !/^<[^\s<>]+>$/u.test(item.internetMessageId) ||
      item.isDraft !== false || item.hasAttachments !== Boolean(draft.attachments.length) || item.subject !== draft.subject ||
      !Array.isArray(item.toRecipients) || item.toRecipients.length !== 1 ||
      address(item.toRecipients[0]?.emailAddress?.address) !== address(draft.recipient) ||
      item.ccRecipients?.length !== 0 || item.bccRecipients?.length !== 0 ||
      item.body?.contentType?.toLowerCase() !== 'text' || textBody(item.body.content) !== textBody(draft.body) || !hasMarker(item, marker)) return null;
  return { provider, operationId: intent.operationId, intentDigest: intent.intentDigest, outcome: 'sent',
    id: item.id, version: item.changeKey, caseId: intent.operationId, acceptedAt: item.sentDateTime,
    internetMessageId: item.internetMessageId };
}

async function verifySentAttachments(mailbox, messageUrl, approved) {
  const attachments = new URL(`${messageUrl.pathname}/attachments`, mailboxGraphRoot);
  attachments.search = new URLSearchParams({ '$select': 'id,name,isInline', '$top': '8' });
  const page = await mailbox.get(attachments);
  if (!Array.isArray(page?.value) || page.value.length !== approved.length || page['@odata.nextLink']) return false;
  const expected = approved.map(item => JSON.stringify([item.name, item.revision])).sort();
  const observed = [];
  let remaining = maxAttachmentBytes;
  for (const file of page.value) {
    if (!graphResourceId(file?.id, 500) || ![fileAttachment, 'microsoft.graph.fileAttachment'].includes(file['@odata.type']) ||
        file.isInline !== false || typeof file.name !== 'string') return false;
    const download = new URL(`${attachments.pathname}/${encodeURIComponent(file.id)}/$value`, mailboxGraphRoot);
    const bytes = await mailbox.getBytes(download, remaining);
    if (!Buffer.isBuffer(bytes) || bytes.length > remaining) return false;
    remaining -= bytes.length;
    observed.push(JSON.stringify([file.name, revisionForBytes(bytes)]));
  }
  return JSON.stringify(observed.sort()) === JSON.stringify(expected);
}

/** The local send owner claims the operation once. Recovery reads only Sent Items. */
export function createGraphSupplierProvider({ getBindings, transport = createGraphMailboxTransport(), readAttachment, mailboxReader }) {
  const eligible = draft => canSendKind(draft) && (!draft.attachments.length || typeof readAttachment === 'function');
  function grants(principalId, topicId) {
    return (getBindings() ?? []).filter(grant => grant.principalId === principalId && grant.topicIds.includes(topicId));
  }
  function bindingFor(draft, principalId, action) {
    const matches = grants(principalId, draft.topicId).filter(grant => grant.id === draft.mailboxBinding);
    if (matches.length !== 1) return null;
    const [binding] = matches;
    if (action === 'reconcile') return binding;
    if (binding.allowSend !== true) return null;
    const quoteScope = draft.quoteEmail?.scope;
    if (quoteScope && (binding.id !== quoteScope.accountBinding ||
        !quoteScope.folders.every(id => binding.folders.some(folder => folder.id === id)))) return null;
    return binding;
  }
  function authorize(intent, action) {
    if (!eligible(intent.draft)) return false;
    const binding = bindingFor(intent.draft, intent.principalId, action);
    return Boolean(binding && intent.draft.mailboxGrant === outlookMailboxGrantRevision(binding));
  }
  function operation(intent, action, current = () => {}) {
    const binding = bindingFor(intent.draft, intent.principalId, action);
    const assertCurrent = () => {
      current();
      if (!authorize(intent, action) || bindingFor(intent.draft, intent.principalId, action)?.accessTokenFile !== binding?.accessTokenFile) {
        throw new SourceServiceError('unauthenticated', 'The approved Outlook sending account changed.');
      }
    };
    assertCurrent();
    return { binding, assertCurrent, marker: hash([intent.operationId, intent.intentDigest]) };
  }
  async function readSent(mailbox, intent, marker) {
    const draft = intent.draft;
    const url = new URL('me/mailFolders/sentitems/messages', mailboxGraphRoot);
    url.search = new URLSearchParams({
      '$top': '50',
      '$select': 'id,changeKey,sentDateTime,internetMessageHeaders',
      '$filter': `sentDateTime ge ${draft.sendAfter} and sentDateTime lt ${draft.sendBefore} and subject eq '${draft.subject.replaceAll("'", "''")}'`,
      '$orderby': 'sentDateTime desc'
    });
    const page = await mailbox.get(url);
    if (!Array.isArray(page?.value) || page.value.length > 50 || page['@odata.nextLink']) return null;
    const matches = page.value.filter(item => hasMarker(item, marker));
    if (matches.length !== 1 || !graphResourceId(matches[0].id, 300)) return null;
    const [matched] = matches;
    const exact = new URL(`me/mailFolders/sentitems/messages/${encodeURIComponent(matched.id)}`, mailboxGraphRoot);
    exact.search = new URLSearchParams({ '$select': 'id,changeKey,internetMessageId,sentDateTime,isDraft,subject,toRecipients,ccRecipients,bccRecipients,body,hasAttachments,internetMessageHeaders' });
    const item = await mailbox.get(exact);
    if (item?.id !== matched.id || item.changeKey !== matched.changeKey) return null;
    const proof = sentProof(item, intent, marker);
    if (!proof || !draft.attachments.length) return proof;
    if (!await verifySentAttachments(mailbox, exact, draft.attachments)) return null;
    const after = await mailbox.get(exact);
    return after?.id === item.id && after.changeKey === item.changeKey ? proof : null;
  }
  async function reconcile(intent, current) {
    const { binding, assertCurrent, marker } = operation(intent, 'reconcile', current);
    const mailbox = await transport.mailbox(binding, { current: assertCurrent });
    const result = await readSent(mailbox, intent, marker);
    assertCurrent();
    return result;
  }
  async function prepareAttachments(intent, current) {
    const attachments = [];
    let remaining = maxAttachmentBytes;
    for (const item of intent.draft.attachments) {
      let bytes;
      try { bytes = await readAttachment(intent.draft.topicId, item, remaining); }
      catch (error) {
        throw new SourceServiceError('not-applied', error?.code === 'invalid-request'
          ? 'Keep Outlook attachments at 2 MiB total or less.' : 'A reviewed Topic attachment changed or could not be read. Select it again.');
      }
      current();
      if (!Buffer.isBuffer(bytes) || revisionForBytes(bytes) !== item.revision) {
        throw new SourceServiceError('not-applied', 'A reviewed Topic attachment changed. Select it again.');
      }
      if (bytes.length > remaining) throw new SourceServiceError('not-applied', 'Keep Outlook attachments at 2 MiB total or less.');
      remaining -= bytes.length;
      attachments.push({ '@odata.type': fileAttachment, name: item.name, contentType: 'application/octet-stream',
        contentBytes: bytes.toString('base64') });
    }
    return attachments;
  }
  async function verifyQuoteEmail(intent, binding, assertCurrent) {
    const original = intent.draft.quoteEmail;
    if (!original) return;
    let record;
    try {
      record = await mailboxReader?.readExact(binding, original.scope, { externalId: original.externalId, version: original.version }, { current: assertCurrent });
    } catch (error) {
      assertCurrent();
      if (error?.code !== 'conflict') throw error;
    }
    assertCurrent();
    if (!record || record.version !== original.version || record.externalId !== original.externalId ||
        address(record.sender) !== address(intent.draft.recipient) || !hasQuoteReference(record, original.reference)) {
      throw new SourceServiceError('not-applied', 'The original Outlook quote, its reference, or its sender could not be verified. Review the original again.');
    }
  }
  return {
    accounts(principalId, topicId) {
      return grants(principalId, topicId).filter(grant => grant.allowSend === true).map(grant => ({ id: grant.id, name: grant.name }));
    },
    bindReview(draft, principalId) {
      if (!eligible(draft)) return draft;
      const binding = bindingFor(draft, principalId, 'send');
      return binding ? { ...draft, mailboxGrant: outlookMailboxGrantRevision(binding) } : draft;
    },
    authorize,
    async verifyQuoteEmail(intent, current) {
      const { binding, assertCurrent } = operation(intent, 'send', current);
      await verifyQuoteEmail(intent, binding, assertCurrent);
    },
    async prepare(intent, current) {
      const { binding, assertCurrent, marker } = operation(intent, 'send', current);
      const mailbox = await transport.mailbox(binding, { current: assertCurrent });
      const attachments = await prepareAttachments(intent, assertCurrent);
      await verifyQuoteEmail(intent, binding, assertCurrent);
      return { mailbox, marker, attachments };
    },
    async dispatch(intent, beforeEffect, current, { mailbox, marker, attachments }) {
      beforeEffect();
      await mailbox.send({ message: {
        subject: intent.draft.subject, body: { contentType: 'Text', content: intent.draft.body },
        toRecipients: [{ emailAddress: { address: intent.draft.recipient } }],
        ...(attachments.length ? { attachments } : {}),
        internetMessageHeaders: [{ name: operationHeader, value: marker }]
      } });
      // The submission has succeeded. Follow-up reads only need the current
      // grant, since the send window or Topic revision can now have changed.
      return reconcile(intent, current);
    },
    reconcile
  };
}
