import { createHash } from 'node:crypto';
import { boundedGraphText, createGraphMailboxTransport, graphResourceId, mailboxGraphRoot } from './graph-mailbox-transport.mjs';
import { SourceServiceError } from '../sources/errors.mjs';

const provider = 'microsoft-graph';
const operationHeader = 'x-command-center-delivery';
const hash = input => createHash('sha256').update(JSON.stringify(input)).digest('hex');
const address = value => typeof value === 'string' ? value.toLowerCase() : '';
const textBody = value => typeof value === 'string' ? value.replace(/\r\n/gu, '\n') : null;
export const outlookMailboxGrantRevision = grant => hash([provider, grant.principalId, grant.id, grant.mailboxId]);
const canSendKind = draft => draft.provider === provider && draft.kind === 'supplier-email' && !draft.attachments.length;

function hasMarker(item, marker) {
  const headers = Array.isArray(item?.internetMessageHeaders) ? item.internetMessageHeaders.filter(header =>
    header?.name?.toLowerCase() === operationHeader) : [];
  return headers.length === 1 && headers[0].value === marker;
}

function sentProof(item, intent, marker) {
  const { draft } = intent;
  if (!graphResourceId(item?.id, 300) || !boundedGraphText(item.changeKey, 300) ||
      !boundedGraphText(item.internetMessageId, 500) || !/^<[^\s<>]+>$/u.test(item.internetMessageId) ||
      item.isDraft !== false || item.hasAttachments !== false || item.subject !== draft.subject ||
      !Array.isArray(item.toRecipients) || item.toRecipients.length !== 1 ||
      address(item.toRecipients[0]?.emailAddress?.address) !== address(draft.recipient) ||
      item.ccRecipients?.length !== 0 || item.bccRecipients?.length !== 0 ||
      item.body?.contentType?.toLowerCase() !== 'text' || textBody(item.body.content) !== textBody(draft.body) || !hasMarker(item, marker)) return null;
  return { provider, operationId: intent.operationId, intentDigest: intent.intentDigest, outcome: 'sent',
    id: item.id, version: item.changeKey, caseId: intent.operationId, acceptedAt: item.sentDateTime,
    internetMessageId: item.internetMessageId };
}

/** The local send owner claims the operation once. Recovery reads only Sent Items. */
export function createGraphSupplierProvider({ getBindings, transport = createGraphMailboxTransport() }) {
  function grants(principalId, topicId) {
    return (getBindings() ?? []).filter(grant => grant.principalId === principalId && grant.topicIds.includes(topicId));
  }
  function bindingFor(draft, principalId, action) {
    const matches = grants(principalId, draft.topicId).filter(grant => grant.id === draft.mailboxBinding);
    if (matches.length !== 1 || action !== 'reconcile' && matches[0].allowSend !== true) return null;
    return matches[0];
  }
  function authorize(intent, action) {
    if (!canSendKind(intent.draft)) return false;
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
    return sentProof(item, intent, marker);
  }
  return {
    accounts(principalId, topicId) {
      return grants(principalId, topicId).filter(grant => grant.allowSend === true).map(grant => ({ id: grant.id, name: grant.name }));
    },
    bindReview(draft, principalId) {
      if (!canSendKind(draft)) return draft;
      const binding = bindingFor(draft, principalId, 'send');
      return binding ? { ...draft, mailboxGrant: outlookMailboxGrantRevision(binding) } : draft;
    },
    authorize,
    async dispatch(intent, beforeEffect, current) {
      const { binding, assertCurrent, marker } = operation(intent, 'send', beforeEffect);
      const mailbox = await transport.mailbox(binding, { current: assertCurrent });
      await mailbox.send({ message: {
        subject: intent.draft.subject, body: { contentType: 'Text', content: intent.draft.body },
        toRecipients: [{ emailAddress: { address: intent.draft.recipient } }],
        internetMessageHeaders: [{ name: operationHeader, value: marker }]
      } });
      // The submission has succeeded. Follow-up reads only need the current
      // grant, since the send window or Topic revision can now have changed.
      return this.reconcile(intent, current);
    },
    async reconcile(intent, current) {
      const { binding, assertCurrent, marker } = operation(intent, 'reconcile', current);
      const mailbox = await transport.mailbox(binding, { current: assertCurrent });
      const result = await readSent(mailbox, intent, marker);
      assertCurrent();
      return result;
    }
  };
}
