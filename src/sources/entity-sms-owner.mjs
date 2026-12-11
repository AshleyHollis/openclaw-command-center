import { isDeepStrictEqual } from 'node:util';
import { isSmsDigest, maxRetainedSmsRows, readEntitySmsSnapshot } from './entity-sms-snapshot.mjs';
import { selectSmsProtection } from './entity-sms-protection.mjs';
import { contactObservation } from './entity-contact-evidence.mjs';
import { matchEntityIdentifiers } from './entity-identifier-matching.mjs';
import { sourceError } from './errors.mjs';
import { entityReviewSlots as slots } from './entity-review-slots.mjs';

const unavailable = () => sourceError('not-found', 'The exact retained SMS is unavailable.');
const matched = (binding, message) => message && binding?.messageRevision === message.messageRevision;
const ordered = (a, b) => b.timestamp - a.timestamp || a.messageId.localeCompare(b.messageId);
const title = message => message.direction === 'sent' ? 'Sent SMS' : 'Received SMS';

function smsContact(message) {
  const { sourceId, messageId, messageRevision, direction, address, timestamp } = message;
  return contactObservation({ sourceKind: 'sms', sourceId, messageId, messageRevision }, {
    account: sourceId, originalId: messageId, address,
    role: direction === 'sent' ? 'recipient' : 'sender', timestamp: new Date(timestamp).toISOString()
  });
}

function matchRecipients(contact, candidates, protections) {
  const reference = { kind: contact.kind, issuer: 'android-sms', accountScope: contact.scope,
    role: contact.role, value: contact.value };
  const byEntity = new Map();
  for (const assignment of candidates) {
    const { entityId, entityRevision, kind, assignmentId, from, until } = assignment;
    if (!byEntity.has(entityId)) byEntity.set(entityId, { entity: { entityId, revision: entityRevision, kind }, identifiers: [] });
    byEntity.get(entityId).identifiers.push({ ...reference, verification: 'explicitly-confirmed-assignment',
      witnessId: assignmentId, from, until });
  }
  const { sourceId, messageId, messageRevision } = contact.evidence;
  return matchEntityIdentifiers({
    instanceId: 'command-center', original: { sourceKind: 'sms', sourceScope: sourceId, id: messageId, revision: messageRevision },
    role: 'recipient', occurredOn: contact.occurredOn, confirmations: [], protections,
    identifiers: [{ ...reference, verification: 'owner-verified-assignment', witnessId: contact.evidenceRevision, from: contact.occurredOn, until: null }],
    candidates: [...byEntity.values()]
  });
}

export function createEntitySmsOwner({ config, metadata, verifyKnowledgeLink }) {
  const prepare = () => readEntitySmsSnapshot(config);
  const protectionIdsFor = messages => [...messages].flatMap(({ messageId, providerRowKey, direction }) =>
    direction === 'sent' ? [messageId, providerRowKey] : [messageId]);
  const readProtections = (sourceId, messages) => {
    const protectionIds = protectionIdsFor(messages.values());
    const list = () => metadata.listSmsMatchProtections(sourceId, protectionIds, null, true);
    const records = list();
    const byMessage = new Map();
    for (const record of records) {
      if (!byMessage.has(record.messageId)) byMessage.set(record.messageId, []);
      byMessage.get(record.messageId).push(record);
    }
    return { protectionIds, records, forMessage(messageId) {
      const message = messages.get(messageId);
      const stable = message?.direction === 'sent' ? byMessage.get(message.providerRowKey) ?? [] : [];
      const protectedEntities = new Set(stable.map(item => item.entityId));
      const legacy = (byMessage.get(messageId) ?? []).filter(item => !protectedEntities.has(item.entityId));
      return [...stable, ...legacy].filter(record => record.active)
        .map(({ entityId, decisionId }) => ({ kind: 'keep-separate', entityId, decisionId }));
    }, assertCurrent() {
      if (!isDeepStrictEqual(list(), records)) throw sourceError('conflict', 'The retained SMS identity protection changed.');
    } };
  };
  const associations = snapshot => metadata.listSmsAssociations(snapshot.sourceId, [...snapshot.messages.keys()]);
  const isUnresolved = (binding, { sourceId, messageId, direction }) =>
    metadata.isEntitySlotUnresolved(slots.sms({ sourceId, messageId, revision: binding.revision }, direction));
  function find(snapshot, input) {
    const message = snapshot.messages.get(input.messageId);
    if (message?.sourceId !== input.sourceId) throw unavailable();
    return message;
  }
  async function prepareExactGroup(evidence) {
    const snapshot = await prepare();
    const messages = new Map();
    for (const row of evidence) {
      const message = find(snapshot, row);
      if (message.messageRevision !== row.messageRevision) throw unavailable();
      messages.set(message.messageId, message);
    }
    const protections = readProtections(snapshot.sourceId, messages);
    return { messages, protections, assertCurrent() { snapshot.assertCurrent(); protections.assertCurrent(); }, close() {} };
  }

  function prepareRecipientAttribution(binding, message, entityId) {
    if (!binding.automaticBasis || message.direction !== 'sent' || !matched(binding, message)) return null;
    const contact = smsContact(message);
    const basis = JSON.parse(binding.automaticBasis);
    if (contact?.evidenceRevision !== basis.evidenceRevision) return null;
    const candidates = metadata.listApplicableEntityContactAssignments(contact);
    const authorizations = metadata.listSmsRecipientAuthorizations(contact);
    if (authorizations.length || candidates.length > 100) return null;
    const result = matchRecipients(contact, candidates, []);
    if (result.status !== 'match' || result.entity.entityId !== entityId
      || !result.witnessIds.includes(basis.assignmentId)) return null;
    const assignment = candidates.find(item => item.assignmentId === basis.assignmentId
      && item.assignmentRevision === basis.assignmentRevision && item.entityId === entityId);
    if (!assignment) return null;
    return {
      basis,
      assertCurrent() {
        if (!isDeepStrictEqual(metadata.listApplicableEntityContactAssignments(contact), candidates)
          || metadata.listSmsRecipientAuthorizations(contact).length) {
          throw sourceError('conflict', 'The verified SMS recipient assignment changed.');
        }
      }
    };
  }

  return {
    prepareExactGroup,
    prepareRecipientAttribution,
    async prepareContact(evidence) {
      const original = await prepareExactGroup([evidence]);
      return { ...original, observation: smsContact(original.messages.get(evidence.messageId)) };
    },
    async list(input, runtime) {
      if (!Number.isSafeInteger(input.offset) || input.offset < 0 || input.offset >= maxRetainedSmsRows
        || (input.snapshotRevision !== undefined && !isSmsDigest(input.snapshotRevision))
        || (input.entityId !== undefined && (typeof input.entityId !== 'string' || !input.entityId.trim() || input.entityId.length > 300))) {
        throw sourceError('invalid-request', 'Select a valid retained SMS page.');
      }
      runtime.assertCurrent();
      const snapshot = await prepare();
      if (input.snapshotRevision !== undefined && input.snapshotRevision !== snapshot.snapshotRevision) {
        throw sourceError('conflict', 'The retained SMS snapshot changed. Reopen the retained SMS review.');
      }
      const link = input.entityId !== undefined && metadata.getEntityKnowledgeLink(input.entityId);
      if (input.entityId !== undefined) {
        if (!await verifyKnowledgeLink(link, runtime)) throw unavailable();
        await runtime.assertKnowledgeCurrent();
        if (!isDeepStrictEqual(metadata.getEntityKnowledgeLink(input.entityId), link)) throw unavailable();
      }
      const linked = new Map(associations(snapshot).map(binding => [binding.messageId, binding]));
      const next = input.offset + 20;
      const page = [...snapshot.messages.values()].sort(ordered).slice(input.offset, next);
      const protections = link ? metadata.listSmsMatchProtections(snapshot.sourceId, protectionIdsFor(page), input.entityId, true) : [];
      const items = page.map(message => {
        const { sourceId, messageId, messageRevision, timestamp, direction, address, body } = message;
        const binding = linked.get(messageId);
        const protection = selectSmsProtection(protections, message);
        return { sourceId, messageId, messageRevision, timestamp, direction, address,
          ...(link && direction === 'sent' ? { canKeepSeparate: binding?.entityId !== link.entityId,
            ...(protection ? { protectionRevision: protection.revision, protectionId: protection.decisionId, keptSeparate: Boolean(protection.active) } : {}) } : {}),
          excerpt: body?.slice(0, 240) ?? null,
          associationRevision: matched(binding, message) ? binding.revision : null,
          ...(matched(binding, message) && (isUnresolved(binding, message) ? { placement: 'unresolved' }
            : binding.automatic ? { automatic: true } : {})) };
      });
      const pendingRecipients = runtime.principalId ? metadata.listPendingSmsRecipientAuthorizations(runtime.principalId, snapshot.sourceId)
        .map(({ authorizationId, knowledge, from, until }) => ({ authorizationId, recordId: knowledge.recordId, from, until })) : [];
      runtime.assertCurrent();
      snapshot.assertCurrent();
      return { items, ...(pendingRecipients.length ? { pendingRecipients } : {}), window: snapshot.window, nextOffset: next < snapshot.messages.size ? next : null,
        sourceId: snapshot.sourceId, snapshotRevision: snapshot.snapshotRevision };
    },
    async establishRecipient(intent, runtime) {
      runtime.assertCurrent();
      const snapshot = await prepare();
      const { sourceId, snapshotRevision } = snapshot;
      const message = find(snapshot, intent);
      const contact = message.direction === 'sent' && smsContact(message);
      if (snapshotRevision !== intent.snapshotRevision || message.messageRevision !== intent.messageRevision || !contact
        || contact.occurredOn < intent.from || intent.until !== null && contact.occurredOn >= intent.until) {
        throw sourceError('conflict', 'Select the same sent SMS and a period that includes its date.');
      }
      const knowledge = intent.knowledge;
      const link = { ...knowledge, recordRevision: knowledge.revision, recordHash: knowledge.hash };
      if (!await verifyKnowledgeLink(link, runtime)) throw sourceError('conflict', 'The selected Knowledge record changed.');
      const previous = associations(snapshot);
      const linked = new Set(previous.map(binding => binding.messageId));
      if (linked.has(message.messageId)) throw sourceError('conflict', 'The selected SMS already has a correspondent.');
      const matches = [];
      for (const row of intent.action === 'sms-establish-recipient' ? snapshot.messages.values() : []) {
        if (row.direction !== 'sent' || row.messageId === message.messageId || linked.has(row.messageId)) continue;
        const observed = smsContact(row);
        if (observed?.key === contact.key && observed.occurredOn >= intent.from
          && (intent.until === null || observed.occurredOn < intent.until)) matches.push(observed);
      }
      await runtime.assertKnowledgeCurrent();
      return metadata.commitEntityIdentity(intent, { ...runtime, contactProof: { ...contact, timestamp: message.timestamp, providerRowKey: message.providerRowKey },
        smsMatchProof: { sourceId, snapshotRevision, previous, matches, messageIds: [...snapshot.messages.keys()] },
        assertCurrent() { runtime.assertCurrent(); snapshot.assertCurrent(); }
      });
    },
    async matchSent(intent, runtime) {
      runtime.assertCurrent();
      const snapshot = await prepare();
      const { sourceId, snapshotRevision } = snapshot;
      if (sourceId !== intent.sourceId || snapshotRevision !== intent.snapshotRevision) {
        throw sourceError('conflict', 'The approved SMS snapshot changed.');
      }
      const previous = associations(snapshot);
      const messageIds = [...snapshot.messages.keys()];
      const protections = readProtections(sourceId, snapshot.messages);
      const previouslyLinked = new Set(previous.map(binding => binding.messageId));
      const matches = [];
      const establishments = new Map();
      const eligibility = new Map();
      const counts = { alreadyLinked: 0, unmatched: 0, needsReview: 0, unavailable: 0, notEligible: 0 };
      const links = new Map();
      const applicable = new Map();
      for (const message of snapshot.messages.values()) {
        // A received row records a claimed sender. The retained sent row
        // instead records the destination selected by the local sender.
        const contact = message.direction === 'sent' && smsContact(message);
        if (!contact) { counts.notEligible++; continue; }
        if (previouslyLinked.has(message.messageId)) { counts.alreadyLinked++; continue; }
        const key = contact.key + contact.occurredOn;
        if (!applicable.has(key)) applicable.set(key, { contact, candidates: metadata.listApplicableEntityContactAssignments(contact),
          authorizations: metadata.listSmsRecipientAuthorizations(contact) });
        const { candidates, authorizations } = applicable.get(key);
        if (authorizations.length) {
          const [authorization] = authorizations;
          if (authorizations.length !== 1 || candidates.length || authorization.operatorId !== runtime.principalId
            || metadata.hasSmsRecipientContactOverlap(authorization) || metadata.getSmsAssociation(authorization.contact.evidence)) {
            counts.needsReview++;
            continue;
          }
          if (message.timestamp <= authorization.contact.timestamp) {
            counts.notEligible++;
            continue;
          }
          const { evidence, providerRowKey, timestamp } = authorization.contact;
          const anchor = snapshot.messages.get(evidence.messageId);
          const observedId = snapshot.providerMessageIds.get(providerRowKey);
          const { startTime, endTime, offset, pageLimitReached } = snapshot.window;
          const originalInCompleteWindow = offset === 0 && !pageLimitReached && timestamp >= startTime && timestamp <= endTime;
          // Earlier authorizations did not retain a row key, so require their exact anchor.
          if ((anchor && anchor.messageRevision !== evidence.messageRevision)
            || (observedId && observedId !== evidence.messageId)
            || (!anchor && (!providerRowKey || originalInCompleteWindow))) {
            counts.needsReview++;
            continue;
          }
          const { authorizationId, knowledge } = authorization;
          if (!eligibility.has(authorizationId)) {
            const status = metadata.getEntityKnowledgeRecordStatus(knowledge);
            const proof = { ...knowledge, recordRevision: knowledge.revision, recordHash: knowledge.hash };
            eligibility.set(authorizationId, !status.entityId && !status.previouslyLinked && Boolean(await verifyKnowledgeLink(proof, runtime)));
          }
          if (!eligibility.get(authorizationId)) { counts.unavailable++; continue; }
          if (!establishments.has(authorizationId)) establishments.set(authorizationId, { authorization, messages: [] });
          establishments.get(authorizationId).messages.push(contact);
          continue;
        }
        if (candidates.length > 100) { counts.needsReview++; continue; }
        const candidateIds = new Set(candidates.map(candidate => candidate.entityId));
        const exclusions = protections.forMessage(message.messageId).filter(item => candidateIds.has(item.entityId));
        const result = matchRecipients(contact, candidates, exclusions);
        if (result.status === 'unmatched') { counts.unmatched++; continue; }
        if (result.status === 'review-needed') { counts.needsReview++; continue; }
        const { entityId, revision } = result.entity;
        if (!links.has(entityId)) {
          const link = metadata.getEntityKnowledgeLink(entityId);
          links.set(entityId, await verifyKnowledgeLink(link, runtime) ? link : null);
        }
        const link = links.get(entityId);
        if (link?.entityRevision !== revision) { counts.unavailable++; continue; }
        const assignment = candidates.find(item => item.entityId === entityId && result.witnessIds.includes(item.assignmentId));
        matches.push({ contact, link, assignment });
      }
      await runtime.assertKnowledgeCurrent();
      return metadata.commitEntityIdentity(intent, {
        ...runtime, smsMatchProof: { sourceId, snapshotRevision, counts, matches, previous, establishments: [...establishments.values()],
          messageIds, protectionIds: protections.protectionIds, protections: protections.records, assessments: [...applicable.values()] },
        assertCurrent() { runtime.assertCurrent(); snapshot.assertCurrent(); }
      });
    },
    async confirm(intent, runtime) {
      const link = metadata.getEntityKnowledgeLink(intent.entityId);
      if (link?.entityRevision !== intent.entityRevision || !await verifyKnowledgeLink(link, runtime)) {
        throw sourceError('conflict', 'The selected correspondent changed.');
      }
      const snapshot = await prepare();
      const message = find(snapshot, intent);
      if (message.messageRevision !== intent.messageRevision || !message.address?.trim()) throw unavailable();
      await runtime.assertKnowledgeCurrent();
      const { sourceId, messageId, messageRevision, direction, providerRowKey } = message;
      return metadata.commitEntityIdentity(intent, {
        ...runtime, smsProof: { sourceId, messageId, messageRevision, direction, providerRowKey },
        assertCurrent() { runtime.assertCurrent(); snapshot.assertCurrent(); }
      });
    },
    async read(input, runtime) {
      const { entityId, sourceId, messageId, associationRevision } = input;
      if (typeof entityId !== 'string' || !entityId.length || entityId.length > 300 || !isSmsDigest(sourceId) || !isSmsDigest(messageId)
        || !Number.isSafeInteger(associationRevision) || associationRevision < 1) {
        throw sourceError('invalid-request', 'Select an exact linked SMS.');
      }
      runtime.assertCurrent();
      const binding = metadata.getSmsAssociation(input);
      const link = metadata.getEntityKnowledgeLink(entityId);
      if (binding?.entityId !== entityId || binding.revision !== associationRevision || !await verifyKnowledgeLink(link, runtime)) throw unavailable();
      const snapshot = await prepare();
      const message = find(snapshot, input);
      await runtime.assertKnowledgeCurrent();
      runtime.assertCurrent();
      snapshot.assertCurrent();
      if (!matched(binding, message) || isUnresolved(binding, message) || !isDeepStrictEqual(metadata.getSmsAssociation(input), binding)
        || !isDeepStrictEqual(metadata.getEntityKnowledgeLink(entityId), link)) throw unavailable();
      return { original: { timestamp: message.timestamp, direction: message.direction, address: message.address, text: message.body } };
    },
    async prepareHistory(entityId, { limit, kind, since, until, sourceOffset = 0 }, runtime) {
      const members = new Set(Array.isArray(entityId) ? entityId : [entityId]);
      let snapshot;
      try { snapshot = await prepare(); }
      catch (error) {
        if (error.code !== 'capability-unavailable') throw error;
        return () => null;
      }
      return () => {
        runtime.assertCurrent();
        try { snapshot.assertCurrent(); } catch (error) {
          if (error.code !== 'capability-unavailable') throw error;
          return null;
        }
        const messages = kind && kind !== 'message' ? [] : associations(snapshot).flatMap(binding => {
          const message = snapshot.messages.get(binding.messageId);
          return members.has(binding.entityId) && matched(binding, message) && !isUnresolved(binding, message)
            && (!since || message.date >= since) && (!until || message.date <= until) ? [{ binding, message }] : [];
        }).sort((a, b) => ordered(a.message, b.message));
        return {
          rows: messages.slice(sourceOffset, sourceOffset + limit).map(({ binding, message }) => ({
            id: 'sms:' + message.messageId, kind: 'message', date: message.date,
            label: title(message) + (binding.automatic ? ' · Matched recipient' : ''),
            sms: { entityId: binding.entityId, sourceId: message.sourceId, messageId: message.messageId, associationRevision: binding.revision }
          })),
          limited: messages.length > sourceOffset + limit,
          retainedSearch: {
            from: new Date(snapshot.window.startTime).toISOString().slice(0, 10),
            through: new Date(snapshot.window.endTime).toISOString().slice(0, 10)
          },
          partialProviderWindow: snapshot.window.offset > 0 || snapshot.window.pageLimitReached
        };
      };
    }
  };
}
