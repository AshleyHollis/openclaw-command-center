import { isDeepStrictEqual } from 'node:util';
import { createHash } from 'node:crypto';
import { sourceError } from './errors.mjs';
import { prepareEntityObservation } from './entity-observation-proof.mjs';
import { findAcceptedEmailForNote, readEntityEmailNote } from '../open-loops/intake-accounting.mjs';
import { isGraphReadId } from '../open-loops/email-reader-locator.mjs';
import { createEntityHistoryCatalog } from './entity-history-catalog.mjs';
import { createEntityFiledDocumentOwner } from './entity-filed-document-owner.mjs';
import { createEntitySmsOwner } from './entity-sms-owner.mjs';
import { contactObservation, normalizeContactEvidence } from './entity-contact-evidence.mjs';
import { prepareEntityCurrentCommitments, readAllocationEmailCommitments, readEmailIdentityWork } from './entity-current-commitments.mjs';
import { createEntityReviewPlanOwner } from './entity-review-plans.mjs';
import { assertCatalogEntityClaim } from './entity-claim-projection.mjs';
import { entityReviewSlots as slots } from './entity-review-slots.mjs';
import { hiddenSourceErrors, prepareBoundEntityEvidence, readBoundEntityHistory } from './entity-history.mjs';

const unavailable = () => sourceError('capability-unavailable', 'The Entity history source is unavailable.');
const emailUnavailable = () => sourceError('not-found', 'The linked email Note is unavailable.');
const messengerUnavailable = () => sourceError('not-found', 'The exact Messenger original is unavailable.');
const digestId = value => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
const isUnavailableHistory = error => hiddenSourceErrors.has(error?.code) ||
  ['history-source-conflict', 'history-incomplete', 'history-destination-rebound', 'history-prefix-conflict',
    'history-proof-conflict', 'stale-revision'].includes(error?.code) || error?.code?.startsWith('messenger-history-source-');
const emailKey = (value, max) => typeof value === 'string' && value.length > 0 && value.length <= max
  && value === value.trim() && !/[\u0000-\u001f\u007f]/u.test(value);

function attachmentPage(attachment, byteOffset) {
  if (!attachment || byteOffset >= attachment.totalBytes) return { status: 'unavailable' };
  const { bytes, ...description } = attachment;
  const chunk = bytes.subarray(byteOffset, byteOffset + 262_144);
  const nextOffset = byteOffset + chunk.length;
  return { status: 'available', ...description, byteOffset, nextOffset, complete: nextOffset === bytes.length,
    contentBase64: chunk.toString('base64') };
}

async function verifyKnowledgeLink(link, { assertCurrent, readKnowledge }) {
  if (!link) return null;
  const { agentId, vaultId, recordId } = link;
  const knowledge = await readKnowledge({ agentId, vaultId, recordId });
  assertCurrent();
  const record = knowledge?.record;
  return knowledge?.agentId === agentId && knowledge.vaultId === vaultId && record?.id === recordId
    && record.type === link.kind && (record.lifecycle === undefined || record.lifecycle === 'active')
    && record.revision === link.recordRevision && record.hash === link.recordHash ? record : null;
}

const catalogEntity = ({ kind, agentId, vaultId, recordId }) => ({ kind, agentId, vaultId, recordId });
const knowledgeLabel = (record, kind) => [record.title, record.name].find(value => typeof value === 'string' && value.trim())
  ?.trim().slice(0, 200) ?? (kind === 'company' ? 'Company' : 'Person');

export function createEntityHistoryOwner({ config, smsConfig, prepareOriginal, assertReviewTopic, getOpenLoop, metadata, outlook, prepareMessengerMessages, messengerConfigured = Boolean(prepareMessengerMessages) }) {
  const catalog = createEntityHistoryCatalog(config);
  const filedDocuments = createEntityFiledDocumentOwner({ metadata, prepareOriginal, verifyKnowledgeLink });
  const sms = createEntitySmsOwner({ config: smsConfig, metadata, verifyKnowledgeLink });
  const reviewPlans = createEntityReviewPlanOwner({ metadata, verifyKnowledgeLink, prepareCatalogReview,
    sources: {
      email: prepareReviewEmail,
      emailIdentityWork: (email, note, workId) => readEmailIdentityWork(metadata, email, note, workId),
      observation: (original, runtime, reserve) => prepareEntityObservation(original, { metadata, prepareOriginal, assertReviewTopic, runtime, reserve }),
      async messenger(historyId, items, runtime) {
        const group = await openMessengerGroup(historyId, items.map(item => item.messageId), runtime);
        const originals = new Map(group.messages.map(item => [item.messageId, item]));
        if (items.some(item => originals.get(item.messageId)?.messageRevision !== item.messageRevision)) throw messengerUnavailable();
        return group;
      },
      sms: rows => sms.prepareExactGroup(rows),
      smsRecipientAttribution: sms.prepareRecipientAttribution,
      document: filedDocuments.prepare,
      async contact(item, runtime) {
        const evidence = normalizeContactEvidence(JSON.parse(item.evidenceJson));
        if (!evidence) throw unavailable();
        const original = evidence.sourceKind === 'sms' ? await sms.prepareContact(evidence) : await prepareEmailContact(evidence, runtime);
        if (original.observation?.evidenceRevision === item.evidenceRevision) return original;
        original.close();
        throw sourceError('not-found', 'The exact reusable contact evidence is unavailable.');
      }
    }
  });

  async function readLinkedRecord(target, _assertCurrent, binding, runtime) {
    const result = await runtime.readKnowledge(target);
    const { record } = result ?? {};
    const links = [...(Array.isArray(record?.about) ? record.about : []), record?.from, record?.to];
    return links.some(link => (link?.id ?? link) === binding.entity.recordId) ? result : null;
  }

  function catalogBindingPlacement(binding) {
    const target = slots.catalog(binding);
    const placement = metadata?.getEntityCatalogPlacement(target);
    return { placement, target: placement ? { ...target, revision: placement.revision } : target };
  }

  function catalogBindingsFor(entries, memberIds, requestedScope, target) {
    return entries.flatMap(entry => {
      const assertedId = metadata?.getEntityByKnowledgeRecord(entry.entity);
      return entry.bindings.flatMap(binding => {
        const { placement, target: active } = catalogBindingPlacement(binding);
        if (target && !isDeepStrictEqual(active, target)) return [];
        if (placement && placement.sourceEntityId !== assertedId) return [];
        const owner = placement?.entityId ?? assertedId;
        if (!(memberIds ? assertedId && memberIds.includes(owner) : !placement && isDeepStrictEqual(entry.entity, requestedScope))) return [];
        return [{ entry, binding, target: active, assertedId, owner }];
      });
    });
  }

  async function prepareCatalogReview(link, runtime, target) {
    const catalogProof = await catalog.prepare(runtime.assertCurrent);
    const originals = [];
    const assertions = new Map();
    const close = () => { for (const original of originals) original.close(); };
    try {
      // A retired Knowledge record is still a historical locator. It cannot
      // silently move its claims to a replacement record during this review.
      if (catalogProof.entries.some(({ entity }) => link.kind === entity.kind && !isDeepStrictEqual(entity, catalogEntity(link))
        && metadata.hasEntityKnowledgeHistory(link.entityId, entity))) throw unavailable();
      const currentBindings = () => catalogBindingsFor(catalogProof.entries, [link.entityId], null, target);
      const bindings = currentBindings();
      for (const { binding: item, assertedId } of bindings) {
        if (!assertedId) throw unavailable();
        if (assertedId !== link.entityId && !assertions.has(assertedId)) {
          const source = metadata.getEntityKnowledgeLink(assertedId);
          if (!await verifyKnowledgeLink(source, runtime)) throw unavailable();
          assertions.set(assertedId, source);
        }
        if (item.claim !== undefined) assertCatalogEntityClaim(item);
        const proof = await prepareBoundEntityEvidence(item, { entity: item.entity, assertCurrent: runtime.assertCurrent,
          readKnowledge: (...args) => readLinkedRecord(...args, runtime), readRetainedEvidence: runtime.readRetainedEvidence, prepareOriginal });
        if (!proof) throw unavailable();
        originals.push(proof);
      }
      const assertCurrent = () => {
        catalogProof.assertCurrent();
        if (!isDeepStrictEqual(currentBindings(), bindings)
          || [...assertions].some(([id, source]) => !isDeepStrictEqual(metadata.getEntityKnowledgeLink(id), source))) {
          throw sourceError('conflict', 'The exact catalog attribution changed.');
        }
        for (const original of originals) original.assertCurrent();
      };
      const destinationEvidence = (item, destination) => {
        assertCurrent();
        const claim = item.claim;
        if (!claim?.targetLineageId) return null;
        const referenced = catalogBindingsFor(catalogProof.entries, [destination]).filter(({ entry, binding, target: active }) =>
          isDeepStrictEqual(entry.entity, item.entity) && binding.claim?.lineageId === claim.targetLineageId
          && binding.claim.derivedFromBindingId === undefined && binding.claim.field === claim.field
          && binding.claim.slot === claim.slot && !metadata.isEntitySlotUnresolved(active));
        if (referenced.length !== 1) throw sourceError('conflict', 'Place the referenced claim with the same Entity before placing this decision.');
        return referenced[0].target;
      };
      assertCurrent();
      return { bindings, assertCurrent, destinationEvidence, close };
    } catch (error) { close(); throw error; }
  }

  async function prepareReviewEmail(item, entityId, runtime) {
    const noteEvidence = readEntityEmailNote(metadata, item);
    const note = noteEvidence?.accepted;
    if (!note || item.companyEmail && note.observedRevision !== item.noteRevision) throw emailUnavailable();
    const current = noteEvidence.current;
    const lease = await prepareOriginal(current, runtime.assertCurrent, { retainContent: false });
    const assertNote = () => {
      runtime.assertCurrent();
      lease.assertCurrent();
      if (lease.note?.revision !== current.observedRevision || !isDeepStrictEqual(readEntityEmailNote(metadata, item), noteEvidence)) throw emailUnavailable();
    };
    try {
      assertNote();
      if (!item.quoteId) return {
        witness: { item, note }, reviewedNoteRevision: current.observedRevision, assertCurrent: assertNote, close: () => lease.close(),
        note: { topicId: current.topicId, referenceId: current.referenceId, path: current.path, observedRevision: current.observedRevision },
        readCommitments() { assertNote(); return readAllocationEmailCommitments(metadata, item, note); }
      };
      const binding = metadata.getEntityQuote({ entityId, quoteId: item.quoteId });
      if (binding?.quoteRevision !== item.revision) throw emailUnavailable();
      const locate = () => metadata.getEmailReaderLocator(item.sourceExternalId, item.sourceVersion);
      const locator = locate();
      if (locator?.graph?.mailboxId !== binding.mailboxId || locator.graph.immutableMessageId !== binding.messageId) throw emailUnavailable();
      const assertCurrent = () => {
        assertNote();
        if (!isDeepStrictEqual(locate(), locator) || !isDeepStrictEqual(metadata.getEntityQuote({ entityId, quoteId: item.quoteId }), binding)) {
          throw emailUnavailable();
        }
        return true;
      };
      const original = await outlook?.readAttachment(locator, binding.attachmentId, { signal: runtime.signal, assertCurrent });
      assertCurrent();
      if (original?.revision !== binding.attachmentRevision) throw emailUnavailable();
      return { witness: { note, binding }, assertCurrent, close: () => lease.close() };
    } catch (error) { lease.close(); throw error; }
  }

  async function prepareEmailContact(evidence, runtime) {
    const noteEvidence = readEntityEmailNote(metadata, evidence);
    const note = noteEvidence?.current;
    if (note?.observedRevision !== evidence.noteRevision) throw emailUnavailable();
    const locate = () => metadata.getEmailReaderLocator(evidence.sourceExternalId, evidence.sourceVersion);
    const locator = locate();
    if (locator?.status !== 'available' || !locator.graph) throw emailUnavailable();
    const lease = await prepareOriginal(note, runtime.assertCurrent);
    const assertCurrent = () => {
      runtime.assertCurrent();
      lease.assertCurrent();
      if (lease.note?.revision !== evidence.noteRevision || !isDeepStrictEqual(locate(), locator)
        || !isDeepStrictEqual(readEntityEmailNote(metadata, evidence), noteEvidence)) throw emailUnavailable();
      return true;
    };
    try {
      assertCurrent();
      const original = await outlook?.readMessage(locator, { signal: runtime.signal, assertCurrent });
      assertCurrent();
      if (!original) throw emailUnavailable();
      return { assertCurrent, close: () => lease.close(), observation: contactObservation(evidence, {
        account: locator.graph.mailboxId, originalId: [locator.graph.immutableMessageId, createHash('sha256').update(JSON.stringify(original)).digest('hex')],
        role: 'sender',
        address: original.sender?.address, timestamp: original.sentAt
      }) };
    } catch (error) {
      lease.close();
      throw error;
    }
  }

  async function withContact(evidence, runtime, finalize) {
    runtime.assertCurrent();
    const source = evidence.sourceKind === 'sms' ? await sms.prepareContact(evidence) : await prepareEmailContact(evidence, runtime);
    try {
      if (!source.observation) throw sourceError('not-found', 'The selected original has no supported contact identifier.');
      await runtime.assertKnowledgeCurrent();
      const assertCurrent = () => {
        runtime.assertCurrent();
        source.assertCurrent();
      };
      assertCurrent();
      return finalize(source.observation, assertCurrent);
    } finally { source.close(); }
  }

  async function suggestEmailSender(evidence, locator, original, runtime) {
    if (original?.status !== 'available' || !locator?.graph) return null;
    const contact = contactObservation({ sourceKind: 'email', ...evidence }, {
      account: locator.graph.mailboxId, originalId: locator.graph.immutableMessageId,
      role: 'sender', address: original.sender?.address, timestamp: original.sentAt
    });
    if (!contact) return null;
    const list = () => metadata.listApplicableEntityContactAssignments(contact);
    const candidates = list();
    const [candidate] = candidates;
    if (!candidate || candidates.length > 100 || candidates.some(item => item.entityId !== candidate.entityId)) return null;
    const { entityId, entityRevision } = candidate;
    const link = metadata.getEntityKnowledgeLink(entityId);
    if (link?.entityRevision !== entityRevision || !await verifyKnowledgeLink(link, runtime)) return null;
    await runtime.assertKnowledgeCurrent();
    if (!isDeepStrictEqual(metadata.getEntityKnowledgeLink(entityId), link) || !isDeepStrictEqual(list(), candidates)) return null;
    return { entityId, entityRevision };
  }

  async function confirmContactAssignment(intent, runtime) {
    const link = metadata.getEntityKnowledgeLink(intent.entityId);
    if (link?.entityRevision !== intent.entityRevision || !await verifyKnowledgeLink(link, runtime)) {
      throw sourceError('conflict', 'The selected contact Entity is unavailable or has changed.');
    }
    if (intent.action === 'contact-assignment-withdraw') {
      await runtime.assertKnowledgeCurrent();
      return metadata.commitEntityIdentity(intent, runtime);
    }
    return withContact(normalizeContactEvidence(intent.evidence), runtime, (contactProof, assertCurrent) => {
      if (contactProof.evidenceRevision !== intent.evidenceRevision) throw sourceError('conflict', 'The selected contact changed.');
      return metadata.commitEntityIdentity(intent, { ...runtime, contactProof, assertCurrent });
    });
  }

  function relatedWork(entry, visible) {
    const visibleBindings = new Map(visible.map(binding => [binding.id, binding.topicId]));
    return entry.relatedWork.flatMap(ref => {
      const topicId = visibleBindings.get(ref.bindingId);
      if (!topicId) return [];
      const loop = getOpenLoop(ref.loopId);
      if (!loop || loop.loopId !== ref.loopId || loop.stableSubjectId !== ref.stableSubjectId || loop.topicId !== topicId) return [];
      return [{ loopId: loop.loopId, title: loop.title, state: loop.state, ...(loop.dueAt ? { dueAt: loop.dueAt } : {}) }];
    });
  }

  async function confirmEmailAssociation(intent, runtime) {
    const link = metadata.getEntityKnowledgeLink(intent.entityId);
    if (link?.entityRevision !== intent.entityRevision || intent.action === 'email-company' && link.kind !== 'company'
      || !await verifyKnowledgeLink(link, runtime)) {
      throw sourceError('conflict', 'The selected Entity is unavailable or has changed.');
    }
    const note = readEntityEmailNote(metadata, intent)?.current;
    if (!note || note.observedRevision !== intent.noteRevision) {
      throw sourceError('conflict', 'The accepted email Note is unavailable or has changed.');
    }
    const lease = await prepareOriginal(note, runtime.assertCurrent);
    try {
      if (lease.note?.revision !== note.observedRevision || typeof lease.assertCurrent !== 'function') {
        throw sourceError('conflict', 'The accepted email Note is unavailable or has changed.');
      }
      const assertCurrent = () => {
        runtime.assertCurrent();
        lease.assertCurrent();
      };
      await runtime.assertKnowledgeCurrent();
      return metadata.commitEntityIdentity(intent, { ...runtime, assertCurrent });
    } finally {
      lease.close();
    }
  }

  async function confirmAffiliation(intent, runtime) {
    for (const [entityId, revision, kind] of [
      [intent.personId, intent.personRevision, 'person'], [intent.companyId, intent.companyRevision, 'company']
    ]) {
      const link = metadata.getEntityKnowledgeLink(entityId);
      if (link?.kind !== kind || link.entityRevision !== revision || !await verifyKnowledgeLink(link, runtime)) {
        throw sourceError('conflict', 'The person or company is unavailable or has changed.');
      }
    }
    await runtime.assertKnowledgeCurrent();
    return metadata.commitEntityIdentity(intent, runtime);
  }

  async function confirmQuote(intent, runtime) {
    const link = metadata.getEntityKnowledgeLink(intent.entityId);
    if (link?.kind !== 'company' || link.entityRevision !== intent.entityRevision || !await verifyKnowledgeLink(link, runtime)) {
      throw sourceError('conflict', 'The issuer company is unavailable or has changed.');
    }
    const note = readEntityEmailNote(metadata, intent)?.current;
    if (!note || note.observedRevision !== intent.noteRevision) {
      throw sourceError('conflict', 'The accepted email Note is unavailable or has changed.');
    }
    const locate = () => metadata.getEmailReaderLocator(intent.sourceExternalId, intent.sourceVersion);
    const locator = locate();
    const lease = await prepareOriginal(note, runtime.assertCurrent);
    try {
      const assertCurrent = () => {
        runtime.assertCurrent();
        lease.assertCurrent();
        if (lease.note?.revision !== note.observedRevision || !isDeepStrictEqual(locate(), locator)) {
          throw sourceError('conflict', 'The selected quote source has changed.');
        }
      };
      const attachment = await outlook?.readAttachment(locator, intent.attachmentId, {
        signal: runtime.signal,
        async assertCurrent() {
          await runtime.assertKnowledgeCurrent();
          assertCurrent();
          return true;
        }
      });
      if (attachment?.revision !== intent.attachmentRevision) {
        throw sourceError('conflict', 'The exact quote attachment is unavailable or has changed.');
      }
      await runtime.assertKnowledgeCurrent();
      const quoteProof = { mailboxId: locator.graph.mailboxId, messageId: locator.graph.immutableMessageId,
        attachmentRevision: attachment.revision, attachmentName: attachment.name.trim().slice(0, 200).trim() };
      return metadata.commitEntityIdentity(intent, { ...runtime, assertCurrent, quoteProof });
    } finally { lease.close(); }
  }

  async function confirmQuoteCopy(intent, runtime) {
    const { entityId, entityRevision, quoteId, quoteRevision, referenceId, associationRevision, decision } = intent;
    const link = metadata.getEntityKnowledgeLink(entityId);
    if (link?.kind !== 'company' || link.entityRevision !== entityRevision || !await verifyKnowledgeLink(link, runtime)) {
      throw sourceError('conflict', 'The issuer company changed.');
    }
    if (decision === 'separate') {
      await runtime.assertKnowledgeCurrent();
      return metadata.commitEntityIdentity(intent, runtime);
    }
    const quote = metadata.getEntityQuote({ entityId, quoteId });
    const file = metadata.getFiledDocumentAssociation(referenceId);
    if (quote?.quoteRevision !== quoteRevision || file?.revision !== associationRevision || file.kind !== 'quote'
      || file.entityId !== entityId || quote.attachmentRevision !== file.observedRevision) {
      throw sourceError('conflict', 'Select the same exact Outlook and filed quote revisions.');
    }
    const email = await prepareReviewEmail({ ...quote, revision: quoteRevision }, entityId, runtime);
    try {
      const filed = await filedDocuments.prepare(file, runtime);
      try {
        await runtime.assertKnowledgeCurrent();
        return metadata.commitEntityIdentity(intent, {
          ...runtime, quoteCopyProof: { quote: email.witness.binding, file },
          assertCurrent() { runtime.assertCurrent(); email.assertCurrent(); filed.assertCurrent(); }
        });
      } finally { filed.close(); }
    } finally { email.close(); }
  }

  async function openMessengerGroup(historyId, messageIds, runtime) {
    runtime.assertCurrent();
    if (!prepareMessengerMessages) throw messengerUnavailable();
    try {
      return await prepareMessengerMessages({ historyId, messageIds }, runtime);
    } catch (error) {
      if (isUnavailableHistory(error)) throw messengerUnavailable();
      throw error;
    }
  }

  async function confirmMessengerSender(intent, runtime) {
    const link = metadata.getEntityKnowledgeLink(intent.entityId);
    if (link?.entityRevision !== intent.entityRevision || !await verifyKnowledgeLink(link, runtime)) {
      throw sourceError('conflict', 'The sender Entity is unavailable or has changed.');
    }
    const selections = intent.messages ?? [intent];
    const group = await openMessengerGroup(intent.historyId, selections.map(item => item.messageId), runtime);
    const selected = new Map(group.messages.map(message => [message.messageId, message]));
    const authors = new Set();
    const messengerProofs = selections.map(item => {
      const message = selected.get(item.messageId);
      if (message?.messageRevision !== item.messageRevision) throw messengerUnavailable();
      authors.add(message.author);
      return { historyId: intent.historyId, messageId: message.messageId, messageRevision: message.messageRevision,
        date: message.timestamp.slice(0, 10) };
    });
    if (authors.size !== 1) throw sourceError('conflict', 'Select messages with the same observed sender in this history.');
    await runtime.assertKnowledgeCurrent();
    return metadata.commitEntityIdentity(intent, { ...runtime, messengerProof: messengerProofs[0], messengerProofs,
      assertCurrent() { runtime.assertCurrent(); group.assertCurrent(); } });
  }

  async function prepareMessengerHistory(entityId, { limit, kind, since, until, sourceOffset }, runtime) {
    if (kind && kind !== 'message') return () => ({ rows: [], limited: false });
    const list = () => {
      const candidates = metadata.listEntityMessengerHistory(entityId, { limit: limit + 1, since, until, sourceOffset });
      const window = sourceOffset === undefined ? candidates : candidates.slice(0, limit);
      const bounds = since || until ? metadata.listEntityMessengerHistory(entityId, { limit: limit + 1 }) : candidates;
      return { items: window.filter(item => !metadata.isEntitySlotUnresolved(slots.messenger(item))),
        limited: bounds.length > limit, ...(sourceOffset === undefined ? {} : { candidates }) };
    };
    const selected = list();
    const threads = new Map();
    for (const item of selected.items.slice(0, limit)) {
      if (!threads.has(item.historyId)) threads.set(item.historyId, []);
      threads.get(item.historyId).push(item);
    }
    const expectedRows = selected.items.slice(0, limit).length;
    const groups = [];
    for (const [historyId, items] of threads) {
      try { groups.push({ items, ...await openMessengerGroup(historyId, items.map(item => item.messageId), runtime) }); }
      catch (error) { if (!isUnavailableHistory(error)) throw error; }
    }
    return () => {
      runtime.assertCurrent();
      if (!isDeepStrictEqual(list(), selected)) throw sourceError('conflict', 'Entity history changed. Refresh to continue.');
      const rows = groups.flatMap(({ items, messages, assertCurrent }) => {
        try { assertCurrent(); } catch (error) {
          if (isUnavailableHistory(error)) return [];
          throw error;
        }
        return items.flatMap(item => {
          const message = messages.find(value => value.messageId === item.messageId && value.messageRevision === item.messageRevision);
          if (!message || message.timestamp.slice(0, 10) !== item.date) return [];
          const messenger = { entityId: item.entityId, historyId: item.historyId, messageId: item.messageId, associationRevision: item.revision };
          return [{ id: 'messenger:' + createHash('sha256').update(JSON.stringify(messenger)).digest('hex'),
            date: item.date, kind: 'message', label: 'Messenger · ' + message.author.slice(0, 160), messenger }];
        });
      });
      return { rows, limited: selected.limited, partial: rows.length < expectedRows };
    };
  }

  async function prepareEmailHistory(entityId, { kind, since, until, ...query }, runtime) {
    const { assertCurrent } = runtime;
    const members = new Set(Array.isArray(entityId) ? entityId : [entityId]);
    const list = () => {
      const ownerQuery = { ...query, includeQuoteContext: true, includeCompany: true };
      const candidates = metadata.listEntityEmailHistory(entityId, { ...ownerQuery, kind, since, until });
      const window = query.sourceOffset === undefined ? candidates : candidates.slice(0, Math.max(0, query.limit - 1));
      const bounds = query.limit > 0 && (kind || since || until) ? metadata.listEntityEmailHistory(entityId, ownerQuery) : candidates;
      return { items: window.filter(item => !metadata.isEntitySlotUnresolved(slots.email(item))),
        limited: query.limit > 0 && bounds.length === query.limit, ...(query.sourceOffset === undefined ? {} : { candidates }) };
    };
    const listAffiliations = () => metadata.listEntityAffiliations(entityId).filter(item =>
      ![item.personId, item.companyId].some(id => metadata.isEntitySlotUnresolved(slots.affiliation(item, id))));
    const selected = list();
    const items = selected.items.slice(0, Math.max(0, query.limit - 1));
    const leases = [];
    const close = () => { for (const { lease } of leases) lease.close(); };
    try {
      const affiliations = listAffiliations();
      const relationships = [];
      const verified = new Map();
      async function party(entityId) {
        if (!verified.has(entityId)) {
          const link = metadata.getEntityKnowledgeLink(entityId);
          const record = await verifyKnowledgeLink(link, runtime);
          verified.set(entityId, record ? { link, label: knowledgeLabel(record, link.kind) } : null);
        }
        return verified.get(entityId);
      }
      for (const affiliation of affiliations) {
        const person = await party(affiliation.personId);
        const company = await party(affiliation.companyId);
        if (person && company) relationships.push({ affiliation, person, company });
      }
      for (const item of items) {
        assertCurrent();
        const noteEvidence = readEntityEmailNote(metadata, item);
        const note = noteEvidence?.accepted;
        if (!note || item.companyEmail && note.observedRevision !== item.noteRevision) continue;
        let lease;
        try {
          lease = await prepareOriginal(noteEvidence.current, assertCurrent);
          if (lease.note?.revision === noteEvidence.current.observedRevision) {
            leases.push({ lease, item, noteEvidence });
            lease = undefined;
          }
        } catch (error) {
          if (!hiddenSourceErrors.has(error?.code)) throw error;
        } finally { lease?.close(); }
      }
      return {
        close,
        relationships() {
          if (!isDeepStrictEqual(listAffiliations(), affiliations)) {
            throw sourceError('conflict', 'Entity affiliations changed. Refresh to continue.');
          }
          return relationships.filter(({ person, company }) => [person, company].every(({ link }) =>
            isDeepStrictEqual(metadata.getEntityKnowledgeLink(link.entityId), link)))
            .map(({ affiliation, person, company }) => ({ ...affiliation,
              label: members.has(affiliation.personId) ? company.label : person.label,
              personLabel: person.label, personRevision: person.link.entityRevision,
              companyLabel: company.label, companyRevision: company.link.entityRevision }));
        },
        read() {
          assertCurrent();
          if (!isDeepStrictEqual(list(), selected)) throw sourceError('conflict', 'Entity history changed. Refresh to continue.');
          const rows = leases.flatMap(({ lease, item, noteEvidence }) => {
            try { lease.assertCurrent(); } catch (error) {
              if (hiddenSourceErrors.has(error?.code)) return [];
              throw error;
            }
            if (!isDeepStrictEqual(readEntityEmailNote(metadata, item), noteEvidence)) return [];
            const email = item.quoteId ? { entityId: item.entityId, quoteId: item.quoteId, quoteRevision: item.revision,
              ...(item.quoteContext ? { quoteContext: true } : {}) }
              : { entityId: item.entityId, sourceExternalId: item.sourceExternalId, sourceVersion: item.sourceVersion,
                ...(item.companyEmail ? { companyRevision: item.revision } : {}) };
            const id = createHash('sha256').update(JSON.stringify(email)).digest('hex');
            const label = item.label ?? noteEvidence.accepted.path.split('/').at(-1)?.replace(/\.md$/iu, '').slice(0, 200) ?? 'Outlook email';
            return [{ id: 'email:' + id, email, kind: item.kind, date: item.date, documentRevision: item.documentRevision,
              label: item.quoteContext ? label.slice(0, 182) + ' · Confirmed quote' : label }];
          });
          return { rows, limited: selected.limited, partial: rows.length < items.length };
        }
      };
    } catch (error) { close(); throw error; }
  }

  async function readEntry(input, entries, runtime, retainCatalogVisibility = false, entityId) {
    const { assertCurrent, readKnowledge, assertKnowledgeCurrent, readRetainedEvidence } = runtime;
    const authorized = [];
    for (const candidate of entries) {
      const { agentId, vaultId, recordId, kind } = candidate.entity;
      const nativeEntity = await readKnowledge({ agentId, vaultId, recordId });
      assertCurrent();
      const { record } = nativeEntity ?? {};
      if (nativeEntity?.agentId === agentId && nativeEntity?.vaultId === vaultId && record?.id === recordId
        && record?.type === kind && (record.lifecycle === undefined || record.lifecycle === 'active')
        && (!candidate.assertedLink || record.revision === candidate.assertedLink.recordRevision
          && record.hash === candidate.assertedLink.recordHash)) authorized.push(candidate);
    }
    return readBoundEntityHistory({
      input, assertCurrent, publish: retainCatalogVisibility ? undefined : runtime.publish, readKnowledge: (...args) => readLinkedRecord(...args, runtime),
      assertKnowledgeCurrent, readRetainedEvidence, prepareOriginal, retainCatalogVisibility,
      authorizedEntities: authorized.length ? authorized.map(value => value.entity) : [input.entity],
      loadBindings: () => authorized.flatMap(value => value.bindings),
      showBindingIdentityDetails: binding => !authorized.some(entry => entry.placedBindingIds?.has(binding.id)),
      listRelatedWork: visible => [...new Map(authorized.flatMap(value => relatedWork(value, visible))
        .map(work => [work.loopId, work])).values()],
      ...(entityId ? { prepareEmailHistory: query => prepareEmailHistory(entityId, query, runtime),
        prepareCommitments: workId => prepareEntityCurrentCommitments({ entityId, workId, metadata, prepareOriginal,
          prepareFiledDocument: document => filedDocuments.prepare(document, { ...runtime, assertCurrent }),
          runtime: { ...runtime, assertCurrent } }),
        ...(prepareMessengerMessages ? { prepareMessengerHistory: query => prepareMessengerHistory(entityId, query, runtime) } : {}),
        messengerCoverageReason: messengerConfigured ? 'source-unavailable' : 'not-configured',
        prepareFiledDocuments: query => filedDocuments.prepareHistory(entityId, query, runtime),
        listQuoteCopies: referenceIds => metadata.listQuoteCopyDecisions(referenceIds),
        ...(smsConfig ? { prepareSmsHistory: query => sms.prepareHistory(entityId, query, runtime) } : {}) } : {})
    });
  }

  return {
    filedDocuments,
    prepareReviewPlan: reviewPlans.prepare,
    prepareReviewAllocation: reviewPlans.prepareAllocation,
    sms,
    async reviewContactAssignment(input, runtime) {
      const evidence = normalizeContactEvidence(input.evidence);
      if (!evidence || !emailKey(input.entityId, 300)) throw sourceError('invalid-request', 'Select an exact original and Entity.');
      const link = metadata.getEntityKnowledgeLink(input.entityId);
      if (!await verifyKnowledgeLink(link, runtime)) throw sourceError('not-found', 'The selected Entity is unavailable.');
      return withContact(evidence, runtime, observation => {
        if (!isDeepStrictEqual(metadata.getEntityKnowledgeLink(input.entityId), link)) {
          throw sourceError('conflict', 'The selected Entity changed.');
        }
        const { key, ...contact } = observation;
        const assignments = metadata.listEntityContactAssignments(input.entityId, key);
        return { contact, entityRevision: link.entityRevision, assignments: assignments.slice(0, 20).map(item => ({ ...item })),
          ...(assignments.length > 20 ? { truncated: true } : {}) };
      });
    },
    async readMessenger(input, runtime) {
      const { entityId, historyId, messageId, associationRevision } = input;
      if (!emailKey(entityId, 300) || !digestId(historyId) || typeof messageId !== 'string'
        || !/^cc-messenger-history-[a-f0-9]{64}$/u.test(messageId)
        || !Number.isSafeInteger(associationRevision) || associationRevision < 1) {
        throw sourceError('invalid-request', 'Select an exact linked Messenger original.');
      }
      runtime.assertCurrent();
      const resolve = () => {
        const association = metadata.getMessengerSenderAssociation(input);
        return association && !metadata.isEntitySlotUnresolved(slots.messenger(association)) ? association : null;
      };
      const binding = resolve();
      const link = metadata.getEntityKnowledgeLink(entityId);
      if (binding?.entityId !== entityId || binding.revision !== associationRevision
        || !await verifyKnowledgeLink(link, runtime)) throw messengerUnavailable();
      const group = await openMessengerGroup(historyId, [messageId], runtime);
      const [message] = group.messages;
      await runtime.assertKnowledgeCurrent();
      runtime.assertCurrent();
      group.assertCurrent();
      if (message?.messageRevision !== binding.messageRevision || !isDeepStrictEqual(resolve(), binding) ||
        !isDeepStrictEqual(metadata.getEntityKnowledgeLink(entityId), link)) throw messengerUnavailable();
      return { author: message.author, timestamp: message.timestamp, text: message.text, position: message.position };
    },
    async reviewEmail(input, runtime) {
      const { assertCurrent, signal } = runtime;
      const { topicId, referenceId, path, observedRevision, includeOriginal, attachmentId, byteOffset = 0 } = input;
      const note = { topicId, referenceId, path, observedRevision };
      if (!emailKey(topicId, 500) || !emailKey(referenceId, 500) || !emailKey(path, 1000) || !emailKey(observedRevision, 300)
        || (includeOriginal !== undefined && typeof includeOriginal !== 'boolean')
        || (attachmentId !== undefined && (!isGraphReadId(attachmentId) || includeOriginal))
        || (input.byteOffset !== undefined && !attachmentId) || !Number.isSafeInteger(byteOffset) || byteOffset < 0) {
        throw sourceError('invalid-request', 'Select the exact retained email Note.');
      }
      assertCurrent();
      const find = () => findAcceptedEmailForNote(metadata, note, { includeSupportingRevisions: true });
      const evidence = find();
      if (!evidence) return { evidence: null };
      const lease = await prepareOriginal(note, assertCurrent);
      try {
        const assertEvidenceCurrent = () => {
          assertCurrent();
          lease.assertCurrent();
          if (lease.note?.revision !== observedRevision || !isDeepStrictEqual(find(), evidence)) throw emailUnavailable();
        };
        assertEvidenceCurrent();
        if (!includeOriginal && !attachmentId) return { evidence };
        const locate = () => metadata.getEmailReaderLocator(evidence.sourceExternalId, evidence.sourceVersion);
        const locator = locate();
        const graphRuntime = { signal, assertCurrent() {
          assertEvidenceCurrent();
          return isDeepStrictEqual(locate(), locator);
        } };
        if (attachmentId) {
          const file = await outlook?.readAttachment(locator, attachmentId, graphRuntime);
          const current = graphRuntime.assertCurrent();
          const attachment = attachmentPage(current ? file : null, byteOffset);
          const quote = attachment.status === 'available' && metadata.getOutlookQuoteAssociation(locator.graph, attachmentId);
          const unresolved = quote && metadata.isEntitySlotUnresolved(slots.email(quote));
          return { evidence, attachment, ...(attachment.status === 'available' ? {
            quote: unresolved ? { quoteId: quote.quoteId, revision: quote.revision, placement: 'unresolved' } : quote ? { ...quote } : null
          } : {}) };
        }
        const original = await outlook?.readMessage(locator, graphRuntime);
        const attachments = await outlook?.listAttachments(locator, graphRuntime);
        const senderSuggestion = !metadata.getEmailSenderAssociation(evidence) && graphRuntime.assertCurrent()
          ? await suggestEmailSender(evidence, locator, original, runtime) : null;
        const current = graphRuntime.assertCurrent();
        const sender = metadata.getEmailSenderAssociation(evidence);
        const unresolved = sender && metadata.isEntitySlotUnresolved(slots.email({ ...evidence, ...sender }));
        const company = metadata.getEmailCompanyAssociation(evidence);
        const unresolvedCompany = company && metadata.isEntitySlotUnresolved(slots.email({ ...evidence, ...company, companyEmail: true }));
        const acceptedNote = readEntityEmailNote(metadata, evidence)?.accepted;
        const identityWork = sender || !acceptedNote ? [] : readEmailIdentityWork(metadata, evidence, acceptedNote);
        return { evidence, ...(identityWork.length ? { identityWork } : {}), sender: unresolved ? { revision: sender.revision, placement: 'unresolved' } : sender ? { ...sender } : null,
          ...(company ? { company: unresolvedCompany ? { revision: company.revision, placement: 'unresolved' } : { ...company } } : {}),
          ...(current && !sender && senderSuggestion ? { senderSuggestion } : {}),
          original: current && original || { status: 'unavailable' },
          attachments: current && attachments || { status: 'unavailable' } };
      } finally { lease.close(); }
    },
    async lookup({ query }, runtime) {
      if (!emailKey(query, 160)) throw sourceError('invalid-request', 'Enter a person or company name.');
      const scope = await runtime.findKnowledge(query);
      if (!scope) throw unavailable();
      const { agentId, vaultId, recordIds } = scope;
      const selected = [];
      for (const recordId of recordIds) {
        const result = await runtime.readKnowledge({ agentId, vaultId, recordId });
        const record = result?.record;
        if (result?.agentId !== agentId || result.vaultId !== vaultId || record?.id !== recordId
          || !['person', 'company'].includes(record.type) || (record.lifecycle !== undefined && record.lifecycle !== 'active')
          || !Number.isSafeInteger(record.revision) || record.revision < 1 || !/^[a-f0-9]{64}$/u.test(record.hash)) continue;
        const knowledge = { kind: record.type, agentId, vaultId, recordId, revision: record.revision, hash: record.hash };
        selected.push({ knowledge, label: knowledgeLabel(record, record.type),
          ...(typeof record.summary === 'string' && record.summary.trim() ? { summary: record.summary.trim().slice(0, 280) } : {}) });
      }
      await runtime.assertKnowledgeCurrent();
      runtime.assertCurrent();
      return { candidates: selected.map(candidate => ({ ...candidate,
        ...metadata.getEntityKnowledgeRecordStatus(candidate.knowledge) })) };
    },
    async readEmail(input, runtime) {
      const { assertCurrent, assertKnowledgeCurrent, signal } = runtime;
      const { quoteId, quoteContext, companyRevision, attachmentId, byteOffset = 0 } = input;
      const byQuote = quoteId !== undefined;
      const byCompany = companyRevision !== undefined;
      if (!emailKey(input.entityId, 300)
        || (byQuote ? !emailKey(quoteId, 300) || input.sourceExternalId !== undefined || input.sourceVersion !== undefined
          : !emailKey(input.sourceExternalId, 500) || !emailKey(input.sourceVersion, 300))
        || (byCompany && (byQuote || !Number.isSafeInteger(companyRevision) || companyRevision < 1))
        || (attachmentId !== undefined && (byQuote || !isGraphReadId(attachmentId)))
        || (input.quoteRevision !== undefined && (!byQuote || !Number.isSafeInteger(input.quoteRevision) || input.quoteRevision < 1))
        || (quoteContext !== undefined && (quoteContext !== true || !byQuote || input.quoteRevision === undefined || input.byteOffset !== undefined))
        || (input.byteOffset !== undefined && !(byQuote || attachmentId))
        || ((attachmentId || input.byteOffset !== undefined) && (input.includeOriginal || input.includeAttachments))
        || !Number.isSafeInteger(byteOffset) || byteOffset < 0
        || (input.includeOriginal !== undefined && typeof input.includeOriginal !== 'boolean')
        || (input.includeAttachments !== undefined && (byQuote || typeof input.includeAttachments !== 'boolean'))) {
        throw sourceError('invalid-request', 'An exact Entity and accepted email version are required.');
      }
      assertCurrent();
      const resolve = () => {
        const association = byQuote ? metadata.getEntityQuote(input)
          : byCompany ? metadata.getEntityEmailCompany(input) : metadata.getEntityEmailSender(input);
        return association && !metadata.isEntitySlotUnresolved(slots.email({
          ...input, ...association, companyEmail: byCompany, revision: association.associationRevision
        })) ? association : null;
      };
      const binding = resolve();
      const link = byQuote ? metadata.getEntityKnowledgeLink(input.entityId) : binding;
      if (!binding || (input.quoteRevision !== undefined && binding.quoteRevision !== input.quoteRevision)
        || byCompany && binding.associationRevision !== companyRevision
        || !await verifyKnowledgeLink(link, runtime)) throw emailUnavailable();

      const outcome = { ...(byQuote ? binding : input), outcomeId: binding.outcomeId };
      const noteEvidence = readEntityEmailNote(metadata, outcome);
      const note = noteEvidence?.accepted;
      if (!note || byCompany && note.observedRevision !== binding.noteRevision) throw emailUnavailable();
      const lease = await prepareOriginal(noteEvidence.current, assertCurrent);
      try {
        const assertEvidenceCurrent = () => {
          assertCurrent();
          lease.assertCurrent();
          if (lease.note?.revision !== noteEvidence.current.observedRevision || typeof lease.note.text !== 'string'
            || Buffer.byteLength(JSON.stringify(lease.note.text)) > 256 * 1024
            || !isDeepStrictEqual(resolve(), binding)
            || (byQuote && !isDeepStrictEqual(metadata.getEntityKnowledgeLink(input.entityId), link))
            || !isDeepStrictEqual(readEntityEmailNote(metadata, outcome), noteEvidence)) throw emailUnavailable();
        };
        const locate = () => metadata.getEmailReaderLocator(outcome.sourceExternalId, outcome.sourceVersion);
        const wantsAttachment = !!(attachmentId || (byQuote && input.byteOffset !== undefined));
        const needsGraph = input.includeOriginal || input.includeAttachments || wantsAttachment;
        const locator = needsGraph ? locate() : null;
        const graphRuntime = { signal, async assertCurrent() {
          await assertKnowledgeCurrent();
          assertEvidenceCurrent();
          return isDeepStrictEqual(locate(), locator);
        } };
        const exact = locator && (!byQuote || locator.graph?.mailboxId === binding.mailboxId
          && locator.graph?.immutableMessageId === binding.messageId);
        const original = exact && input.includeOriginal && await outlook?.readMessage(locator, graphRuntime);
        const files = exact && input.includeAttachments && await outlook?.listAttachments(locator, graphRuntime);
        const attachment = exact && wantsAttachment && await outlook?.readAttachment(locator, binding.attachmentId ?? attachmentId, graphRuntime);
        await assertKnowledgeCurrent();
        assertEvidenceCurrent();
        const stillExact = exact && isDeepStrictEqual(locate(), locator);
        if (wantsAttachment) {
          const matched = stillExact && attachment && (!byQuote || attachment.revision === binding.attachmentRevision);
          return { attachment: attachmentPage(matched ? attachment : null, byteOffset),
            ...(!byQuote && matched ? { outcomeId: outcome.outcomeId, noteRevision: noteEvidence.current.observedRevision } : {}) };
        }
        return { retainedNote: { text: lease.note.text },
          ...(byQuote && !quoteContext ? { quote: { quoteId, quoteRevision: binding.quoteRevision, date: binding.quoteDate } } : {}),
          ...(input.includeOriginal ? { original: stillExact && original || { status: 'unavailable' } } : {}),
          ...(input.includeAttachments ? { attachments: stillExact && files || { status: 'unavailable' } } : {}) };
      } finally {
        lease.close();
      }
    },
    async confirmIdentity(input, runtime) {
      try {
        const intent = structuredClone(input);
        const previous = metadata.reconcileEntityIdentity(intent, runtime);
        if (previous) return previous;
        if (intent.action === 'affiliate') return await confirmAffiliation(intent, runtime);
        if (['email-sender', 'email-company'].includes(intent.action)) return await confirmEmailAssociation(intent, runtime);
        if (intent.action === 'quote-issuer') return await confirmQuote(intent, runtime);
        if (intent.action === 'quote-copy') return await confirmQuoteCopy(intent, runtime);
        if (['messenger-sender', 'messenger-senders'].includes(intent.action)) return await confirmMessengerSender(intent, runtime);
        if (intent.action === 'filed-document-issuer') return await filedDocuments.confirm(intent, runtime);
        if (['sms-correspondent', 'sms-keep-separate', 'sms-withdraw-keep-separate'].includes(intent.action)) return await sms.confirm(intent, runtime);
        if (intent.action === 'sms-match-recipients') return await sms.matchSent(intent, runtime);
        if (['sms-establish-recipient', 'sms-authorize-recipient'].includes(intent.action)) return await sms.establishRecipient(intent, runtime);
        if (intent.action === 'sms-withdraw-recipient') return metadata.commitEntityIdentity(intent, runtime);
        if (['contact-assignment', 'contact-assignment-withdraw'].includes(intent.action)) return await confirmContactAssignment(intent, runtime);
        const { agentId, vaultId, recordId, kind, revision, hash } = intent.knowledge;
        const selected = await runtime.readKnowledge({ agentId, vaultId, recordId });
        runtime.assertCurrent();
        const record = selected?.record;
        if (selected?.agentId !== agentId || selected.vaultId !== vaultId || record?.id !== recordId
          || record.type !== kind || (record.lifecycle !== undefined && record.lifecycle !== 'active')
          || record.revision !== revision || record.hash !== hash) {
          throw sourceError('conflict', 'The selected Knowledge record is unavailable or has changed.');
        }
        await runtime.assertKnowledgeCurrent();
        return metadata.commitEntityIdentity(intent, runtime);
      } catch (error) {
        if (error?.name === 'CommandCenterMetadataError'
          && ['conflict', 'invalid-request', 'unauthenticated', 'recovery-only'].includes(error.code)) {
          throw sourceError(error.code, error.message);
        }
        throw error;
      }
    },
    async list(runtime, { query, searchCursor } = {}) {
      const { assertCurrent, assertKnowledgeCurrent } = runtime;
      const searching = query !== undefined;
      let links;
      let nextSearch;
      if (searchCursor !== undefined && !searching) throw sourceError('invalid-request', 'Enter a person or company name.');
      if (searching) {
        if (!emailKey(query, 160)) throw sourceError('invalid-request', 'Enter a person or company name.');
        const scope = await runtime.findKnowledge(query, { ranked: true, cursor: searchCursor });
        if (!scope) throw unavailable();
        nextSearch = scope.next;
        const { agentId, vaultId, recordIds } = scope;
        links = metadata ? recordIds.map(recordId => {
          const entityId = metadata.getEntityByKnowledgeRecord({ agentId, vaultId, recordId });
          const link = entityId && metadata.getEntityKnowledgeLink(entityId);
          return link?.agentId === agentId && link.vaultId === vaultId && link.recordId === recordId ? link : null;
        }).filter(Boolean) : [];
      } else links = metadata?.listEntityKnowledgeLinks?.(101) ?? [];
      const checks = [];
      try {
        const durable = [];
        for (const link of links.slice(0, 100)) {
          const record = await verifyKnowledgeLink(link, runtime);
          if (!record) continue;
          durable.push({ link, label: knowledgeLabel(record, link.kind) });
        }
        for (const entry of searching ? [] : await catalog.list(assertCurrent)) {
          const visibility = await readEntry({ entity: entry.entity, limit: 1 }, [entry], runtime, true);
          checks.push({ entry, visibility });
          assertCurrent();
        }
        await assertKnowledgeCurrent?.();
        assertCurrent();
        const legacy = checks.filter(({ visibility }) => visibility.isVisible())
          .map(({ entry }) => ({ entity: entry.entity, label: entry.label }));
        const entities = durable.filter(({ link }) => isDeepStrictEqual(metadata.getEntityKnowledgeLink(link.entityId), link))
          .map(({ link, label }) => {
            const index = legacy.findIndex(item => isDeepStrictEqual(item.entity, catalogEntity(link)));
            if (index !== -1) label = legacy.splice(index, 1)[0].label;
            const topology = metadata.getEntityTopology(link.entityId);
            return { entityId: link.entityId, entityRevision: link.entityRevision, kind: link.kind, label,
              reviewTopology: { revision: topology?.topologyRevision ?? 0, merged: Boolean(topology?.active) } };
          });
        entities.push(...legacy);
        entities.sort((a, b) => a.label.localeCompare(b.label));
        const result = { schemaVersion: 1, configured: searching || catalog.configured || entities.length > 0, entities,
          ...(nextSearch ? { nextSearch } : {}),
          ...(smsConfig ? { smsConfigured: true } : {}),
          ...(links.length > 100 ? { entityListTruncated: true } : {}) };
        return runtime.publish ? runtime.publish(result) : result;
      } finally {
        for (const { visibility } of checks) visibility.close();
      }
    },
    async read(input, runtime) {
      const { entityId, ...selection } = input ?? {};
      let { assertCurrent } = runtime;
      let members = entityId;
      let resolution;
      if (entityId !== undefined) {
        if (!emailKey(entityId, 300) || selection.entity !== undefined) throw sourceError('invalid-request', 'Select one exact Entity.');
        runtime.assertCurrent();
        const link = metadata.getEntityKnowledgeLink(entityId);
        if (!await verifyKnowledgeLink(link, runtime)) throw unavailable();
        const topology = metadata.getEntityTopology(entityId);
        let destination = link;
        let other;
        let otherTopology;
        if (topology?.active) {
          const { survivorEntityId, absorbedEntityId, mergeId, mergeRevision } = topology;
          const otherId = entityId === survivorEntityId ? absorbedEntityId : survivorEntityId;
          const candidate = metadata.getEntityKnowledgeLink(otherId);
          if (await verifyKnowledgeLink(candidate, runtime)) {
            other = candidate;
            otherTopology = metadata.getEntityTopology(otherId);
            if (!otherTopology?.active || otherTopology.mergeId !== mergeId || otherTopology.mergeRevision !== mergeRevision) {
              throw sourceError('conflict', 'The selected Entity merge changed. Refresh to continue.');
            }
            if (otherId === survivorEntityId) destination = other;
            members = [survivorEntityId, absorbedEntityId];
            const member = (entry, state) => ({ entityId: entry.entityId, entityRevision: entry.entityRevision,
              topologyRevision: state.topologyRevision });
            const selectedMember = member(link, topology);
            const otherMember = member(other, otherTopology);
            resolution = { mergeId, mergeRevision, survivorEntityId, absorbedEntityId, members: {
              survivor: entityId === survivorEntityId ? selectedMember : otherMember,
              absorbed: entityId === absorbedEntityId ? selectedMember : otherMember
            } };
          } else if (entityId === absorbedEntityId) throw unavailable();
        }
        assertCurrent = () => {
          runtime.assertCurrent();
          if (!isDeepStrictEqual(metadata.getEntityKnowledgeLink(entityId), link)
            || !isDeepStrictEqual(metadata.getEntityTopology(entityId), topology)
            || other && (!isDeepStrictEqual(metadata.getEntityKnowledgeLink(other.entityId), other)
              || !isDeepStrictEqual(metadata.getEntityTopology(other.entityId), otherTopology))) {
            throw sourceError('conflict', 'The selected Entity changed. Refresh to continue.');
          }
        };
        selection.entity = catalogEntity(destination);
      } else if (!catalog.configured) throw unavailable();
      const scopeFence = assertCurrent;
      const catalogProof = await catalog.prepare(scopeFence);
      const currentBindings = () => catalogBindingsFor(catalogProof.entries, members ? [].concat(members) : null, selection.entity)
        .filter(({ target }) => !metadata?.isEntitySlotUnresolved(target));
      const snapshot = currentBindings();
      const entries = new Map();
      for (const { entry, binding, assertedId, owner } of snapshot) {
        if (!entries.has(entry)) entries.set(entry, { ...entry, bindings: [], relatedWork: [], placedBindingIds: new Set(),
          assertedLink: members ? metadata.getEntityKnowledgeLink(assertedId) : null });
        const projected = entries.get(entry);
        projected.bindings.push(binding);
        if (assertedId === owner) projected.relatedWork.push(...entry.relatedWork.filter(work => work.bindingId === binding.id));
        else projected.placedBindingIds.add(binding.id);
      }
      assertCurrent = () => {
        catalogProof.assertCurrent();
        if (!isDeepStrictEqual(currentBindings(), snapshot) || [...entries.values()].some(({ assertedLink }) =>
          assertedLink && !isDeepStrictEqual(metadata.getEntityKnowledgeLink(assertedLink.entityId), assertedLink))) {
          throw sourceError('conflict', 'The exact catalog attribution changed.');
        }
      };
      const purpose = catalogProof.entries.find(candidate => isDeepStrictEqual(candidate.entity, selection.entity))?.claimPurpose
        ?? [...entries.values()].find(candidate => candidate.claimPurpose)?.claimPurpose;
      const claimScope = purpose && input.originalId === undefined && input.workId === undefined
        ? { asOf: new Date().toISOString().slice(0, 10), purpose }
        : undefined;
      const withResolution = history => resolution && selection.originalId === undefined && selection.workId === undefined
        ? { ...history, resolution } : history;
      const publish = runtime.publish && (history => {
        assertCurrent();
        return runtime.publish(withResolution(history));
      });
      const history = await readEntry({ ...selection, ...(claimScope ? { claimScope } : {}) },
        [...entries.values()], { ...runtime, assertCurrent, publish }, false, members);
      if (publish) return history;
      assertCurrent();
      return withResolution(history);
    }
  };
}
