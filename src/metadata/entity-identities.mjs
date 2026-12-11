import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { readEntityEmailNote } from '../open-loops/intake-accounting.mjs';
import { isGraphReadId } from '../open-loops/email-reader-locator.mjs';
import { emailReaderGraphAnchors } from './email-reader-anchors.mjs';
import { normalizeContactEvidence } from '../sources/entity-contact-evidence.mjs';
import { entityReviewSlots as slots } from '../sources/entity-review-slots.mjs';
import { selectSmsProtection } from '../sources/entity-sms-protection.mjs';

const kinds = Object.freeze({ establish: 'entity.establish.v1', relink: 'entity.relink.v1', affiliate: 'entity.affiliate.v1',
  'email-sender': 'entity.email-sender.v1', 'email-company': 'entity.email-company.v1', 'quote-issuer': 'entity.quote-issuer.v1', 'messenger-sender': 'entity.messenger-sender.v1',
  'messenger-senders': 'entity.messenger-senders.v1',
  'quote-copy': 'entity.quote-copy.v1', 'filed-document-issuer': 'entity.filed-document-issuer.v1', 'sms-correspondent': 'entity.sms-correspondent.v1',
  'sms-keep-separate': 'entity.sms-keep-separate.v1', 'sms-withdraw-keep-separate': 'entity.sms-withdraw-keep-separate.v1',
  'contact-assignment': 'entity.contact-assignment.v1', 'contact-assignment-withdraw': 'entity.contact-assignment-withdraw.v1',
  'sms-match-recipients': 'entity.sms-match-recipients.v1', 'sms-establish-recipient': 'entity.sms-establish-recipient.v1',
  'sms-authorize-recipient': 'entity.sms-authorize-recipient.v1', 'sms-withdraw-recipient': 'entity.sms-withdraw-recipient.v1' });
export const isEntityIdentityOperation = kind => Object.values(kinds).includes(kind);
const identifier = value => typeof value === 'string' && value.length > 0 && value.length <= 300
  && value === value.trim() && !/[\u0000-\u001f\u007f]/u.test(value);
const positive = value => Number.isSafeInteger(value) && value >= 1;
const digestId = value => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
const messengerMessageId = value => typeof value === 'string' && /^cc-messenger-history-[a-f0-9]{64}$/u.test(value);
const closed = (value, keys) => value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).every(key => keys.includes(key));
const day = value => value === null || (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/u.test(value)
  && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value);
const historyMembers = value => JSON.stringify(Array.isArray(value) ? value : [value]);
const currentCommitmentEvidence = `FROM open_loop_evidence AS evidence
  JOIN source_observations AS observation USING (observation_id)
  JOIN open_loops AS work USING (loop_id)
  WHERE observation.source_system = 'command-center-capture'
    AND observation.historical_baseline = 0 AND work.topic_id = observation.topic_id
    AND json_extract(observation.facts_json, '$.provenance') = 'explicit'
    AND work.state IN ('confirmed', 'waiting', 'monitoring', 'decision-needed', 'action-running')
    AND (work.payment_state IS NULL OR work.payment_state NOT IN ('paid', 'cancelled'))
    AND (? IS NULL OR work.loop_id = ?)`;

export function installEntityIdentityMetadata(service, { inspect, mutate, ErrorType }) {
  const fail = (code, message) => { throw new ErrorType(code, message); };
  function normalizeIdentity(input) {
    const validAction = input?.action === 'establish' || input?.action === 'relink';
    const relink = input?.action === 'relink';
    if (!closed(input, ['schemaVersion', 'action', 'logicalOperationId', 'knowledge', ...(relink ? ['entityId', 'expectedRevision'] : [])])
      || input.schemaVersion !== 1 || !validAction || !identifier(input.logicalOperationId)
      || (relink && (!identifier(input.entityId) || !positive(input.expectedRevision)))) {
      fail('invalid-request', 'Invalid Entity identity intent.');
    }
    return { schemaVersion: 1, action: input.action, logicalOperationId: input.logicalOperationId,
      knowledge: normalizeKnowledge(input.knowledge),
      ...(relink ? { entityId: input.entityId, expectedRevision: input.expectedRevision } : {}) };
  }

  function normalizeKnowledge(knowledge) {
    if (!closed(knowledge, ['kind', 'agentId', 'vaultId', 'recordId', 'revision', 'hash'])
      || !['person', 'company'].includes(knowledge.kind)
      || ![knowledge.agentId, knowledge.vaultId, knowledge.recordId].every(identifier)
      || !positive(knowledge.revision) || typeof knowledge.hash !== 'string' || !/^[a-f0-9]{64}$/u.test(knowledge.hash)) {
      fail('invalid-request', 'An exact Knowledge record revision is required.');
    }
    const { kind, agentId, vaultId, recordId, revision, hash } = knowledge;
    return { kind, agentId, vaultId, recordId, revision, hash };
  }

  function normalizeAffiliation(input) {
    if (!closed(input, ['schemaVersion', 'action', 'logicalOperationId', 'affiliationId', 'expectedRevision', 'personId',
      'personRevision', 'companyId', 'companyRevision', 'relationship', 'from', 'until'])
      || input.schemaVersion !== 1 || ![input.logicalOperationId, input.personId, input.companyId].every(identifier)
      || input.personId === input.companyId || !positive(input.personRevision) || !positive(input.companyRevision)
      || !(input.affiliationId === null && input.expectedRevision === null || identifier(input.affiliationId) && positive(input.expectedRevision))
      || !['employment', 'represents'].includes(input.relationship) || !day(input.from) || !day(input.until)
      || (input.from !== null && input.until !== null && input.from >= input.until)) {
      fail('invalid-request', 'Confirm an exact person, company, relationship, and effective dates.');
    }
    const { logicalOperationId, affiliationId, expectedRevision, personId, personRevision,
      companyId, companyRevision, relationship, from, until } = input;
    return { schemaVersion: 1, action: 'affiliate', logicalOperationId, affiliationId, expectedRevision, personId,
      personRevision, companyId, companyRevision, relationship, from, until };
  }

  function normalizeEmailAssociation(input) {
    if (!closed(input, ['schemaVersion', 'action', 'logicalOperationId', 'sourceExternalId', 'sourceVersion',
      'outcomeId', 'noteRevision', 'entityId', 'entityRevision', 'expectedRevision'])
      || input.schemaVersion !== 1 || ![input.logicalOperationId, input.sourceVersion, input.outcomeId, input.noteRevision, input.entityId].every(identifier)
      || typeof input.sourceExternalId !== 'string' || input.sourceExternalId.length > 500 || !input.sourceExternalId.trim()
      || !positive(input.entityRevision) || !(input.expectedRevision === null || positive(input.expectedRevision))) {
      fail('invalid-request', 'Confirm an exact accepted email, retained Note revision, and Entity.');
    }
    const { logicalOperationId, sourceExternalId, sourceVersion, outcomeId, noteRevision, entityId, entityRevision, expectedRevision } = input;
    return { schemaVersion: 1, action: input.action, logicalOperationId, sourceExternalId, sourceVersion,
      outcomeId, noteRevision, entityId, entityRevision, expectedRevision };
  }

  function normalizeQuote(input) {
    const { schemaVersion, logicalOperationId, quoteId, expectedRevision, entityId, entityRevision,
      sourceExternalId, sourceVersion, outcomeId, noteRevision, attachmentId, attachmentRevision, quoteDate } = input;
    if (!closed(input, ['schemaVersion', 'action', 'logicalOperationId', 'quoteId', 'expectedRevision', 'entityId',
      'entityRevision', 'sourceExternalId', 'sourceVersion', 'outcomeId', 'noteRevision', 'attachmentId', 'attachmentRevision', 'quoteDate'])
      || schemaVersion !== 1 || ![logicalOperationId, entityId, sourceVersion, outcomeId, noteRevision].every(identifier)
      || typeof sourceExternalId !== 'string' || sourceExternalId.length > 500 || !sourceExternalId.trim() || !positive(entityRevision)
      || !(quoteId === null && expectedRevision === null || identifier(quoteId) && positive(expectedRevision))
      || !isGraphReadId(attachmentId) || typeof attachmentRevision !== 'string' || !/^sha256:[a-f0-9]{64}$/u.test(attachmentRevision)
      || !day(quoteDate)) fail('invalid-request', 'Confirm an exact quote attachment revision, retained email Note, and issuer company.');
    return { schemaVersion, action: 'quote-issuer', logicalOperationId, quoteId, expectedRevision, entityId, entityRevision,
      sourceExternalId, sourceVersion, outcomeId, noteRevision, attachmentId, attachmentRevision, quoteDate };
  }

  function normalizeQuoteCopy(input) {
    const { schemaVersion, logicalOperationId, entityId, entityRevision, quoteId, quoteRevision,
      referenceId, associationRevision, decision, expectedGroupingId } = input;
    const selection = { schemaVersion, action: 'quote-copy', logicalOperationId, entityId, entityRevision,
      quoteId, quoteRevision, referenceId, associationRevision, decision, expectedGroupingId };
    if (!closed(input, Object.keys(selection)) || schemaVersion !== 1
      || ![logicalOperationId, entityId, referenceId, quoteId].every(identifier)
      || ![entityRevision, quoteRevision, associationRevision].every(positive)
      || !(decision === 'group' && expectedGroupingId === null || decision === 'separate' && identifier(expectedGroupingId))) {
      fail('invalid-request', 'Select an exact Outlook quote and its filed copy.');
    }
    return selection;
  }

  function normalizeMessenger(input) {
    const { schemaVersion, logicalOperationId, entityId, entityRevision, historyId, messageId, messageRevision, expectedRevision } = input;
    if (!closed(input, ['schemaVersion', 'action', 'logicalOperationId', 'entityId', 'entityRevision', 'historyId',
      'messageId', 'messageRevision', 'expectedRevision'])
      || schemaVersion !== 1 || !identifier(logicalOperationId) || !identifier(entityId) || !positive(entityRevision)
      || !digestId(historyId) || !digestId(messageRevision) || !messengerMessageId(messageId)
      || !(expectedRevision === null || positive(expectedRevision))) {
      fail('invalid-request', 'Confirm an exact Messenger original and sender Entity.');
    }
    return { schemaVersion, action: 'messenger-sender', logicalOperationId, entityId, entityRevision, historyId, messageId, messageRevision, expectedRevision };
  }

  function normalizeMessengerBatch(input) {
    const { schemaVersion, logicalOperationId, entityId, entityRevision, historyId, messages } = input;
    if (!closed(input, ['schemaVersion', 'action', 'logicalOperationId', 'entityId', 'entityRevision', 'historyId', 'messages'])
      || schemaVersion !== 1 || !identifier(logicalOperationId) || !identifier(entityId) || !positive(entityRevision) || !digestId(historyId)
      || !Array.isArray(messages) || messages.length < 2 || messages.length > 10
      || messages.some(item => !closed(item, ['messageId', 'messageRevision'])
        || !messengerMessageId(item.messageId) || !digestId(item.messageRevision))
      || new Set(messages.map(item => item.messageId)).size !== messages.length) {
      fail('invalid-request', 'Confirm two to ten exact Messenger messages from the same history.');
    }
    const ordered = messages.map(({ messageId, messageRevision }) => ({ messageId, messageRevision }))
      .sort((left, right) => left.messageId.localeCompare(right.messageId));
    return { schemaVersion, action: 'messenger-senders', logicalOperationId, entityId, entityRevision, historyId, messages: ordered };
  }

  function normalizeFiledDocument(input) {
    const { schemaVersion, logicalOperationId, topicId, referenceId, path, observedRevision,
      entityId, entityRevision, expectedRevision, documentKind, documentDate } = input;
    const createIssuer = Object.hasOwn(input, 'knowledge');
    const knowledge = createIssuer ? normalizeKnowledge(input.knowledge) : null;
    if (!closed(input, ['schemaVersion', 'action', 'logicalOperationId', 'topicId', 'referenceId', 'path', 'observedRevision',
      ...(createIssuer ? ['knowledge'] : ['entityId', 'entityRevision']), 'expectedRevision', 'documentKind', 'documentDate'])
      || schemaVersion !== 1 || ![logicalOperationId, topicId, referenceId].every(identifier)
      || typeof path !== 'string' || path.length > 1000 || !path.trim() || path !== path.trim() || /[\u0000-\u001f\u007f]/u.test(path)
      || typeof observedRevision !== 'string' || !/^sha256:[a-f0-9]{64}$/u.test(observedRevision)
      || (createIssuer ? knowledge.kind !== 'company' || expectedRevision !== null
        : !identifier(entityId) || !positive(entityRevision) || !(expectedRevision === null || positive(expectedRevision)))
      || !['quote', 'invoice', 'receipt'].includes(documentKind) || !day(documentDate)) {
      fail('invalid-request', 'Confirm the exact filed quote, invoice, or receipt and its issuer.');
    }
    return { schemaVersion, action: 'filed-document-issuer', logicalOperationId, topicId, referenceId, path, observedRevision,
      ...(createIssuer ? { knowledge } : { entityId, entityRevision }), expectedRevision, documentKind, documentDate };
  }

  function normalizeSms(input) {
    const { schemaVersion, action, logicalOperationId, entityId, entityRevision, sourceId, messageId, messageRevision,
      expectedRevision, expectedProtectionId } = input;
    const keepsSeparate = action === 'sms-keep-separate' || action === 'sms-withdraw-keep-separate';
    if (!closed(input, ['schemaVersion', 'action', 'logicalOperationId', 'entityId', 'entityRevision', 'sourceId',
      'messageId', 'messageRevision', 'expectedRevision', ...(keepsSeparate ? ['expectedProtectionId'] : [])])
      || schemaVersion !== 1 || !identifier(logicalOperationId) || !identifier(entityId) || !positive(entityRevision)
      || ![sourceId, messageId, messageRevision].every(digestId) || !(expectedRevision === null || positive(expectedRevision))
      || action === 'sms-withdraw-keep-separate' && expectedRevision === null
      || expectedProtectionId !== undefined && (expectedRevision === null || !identifier(expectedProtectionId))) {
      fail('invalid-request', 'Confirm the exact SMS original and its Entity.');
    }
    return { schemaVersion, action, logicalOperationId, entityId, entityRevision, sourceId, messageId, messageRevision, expectedRevision,
      ...(expectedProtectionId === undefined ? {} : { expectedProtectionId }) };
  }

  function normalizeContactAssignment(input) {
    const { action, schemaVersion, logicalOperationId, entityId, entityRevision, assignmentId, expectedRevision } = input;
    const withdraw = action === 'contact-assignment-withdraw';
    const base = { action, schemaVersion, logicalOperationId, entityId, entityRevision, assignmentId, expectedRevision };
    if (!closed(input, [...Object.keys(base), ...(!withdraw ? ['evidence', 'evidenceRevision', 'from', 'until'] : [])])
      || schemaVersion !== 1 || !identifier(logicalOperationId) || !identifier(entityId) || !positive(entityRevision)
      || !(!withdraw && assignmentId === null && expectedRevision === null || identifier(assignmentId) && positive(expectedRevision))) {
      fail('invalid-request', 'Select an exact Entity and contact assignment revision.');
    }
    if (withdraw) return base;
    const { evidenceRevision, from, until } = input;
    const evidence = normalizeContactEvidence(input.evidence);
    if (!evidence || !digestId(evidenceRevision) || !day(from) || from === null || !day(until) || until !== null && from >= until) {
      fail('invalid-request', 'Select exact contact evidence and its effective period.');
    }
    return { ...base, evidence, evidenceRevision, from, until };
  }

  function normalizeSmsMatch(input) {
    const { schemaVersion, action, logicalOperationId, sourceId, snapshotRevision } = input;
    const value = { schemaVersion, action, logicalOperationId, sourceId, snapshotRevision };
    if (!closed(input, Object.keys(value)) || schemaVersion !== 1 || !identifier(logicalOperationId)
      || ![sourceId, snapshotRevision].every(digestId)) fail('invalid-request', 'Select the exact approved SMS snapshot.');
    return value;
  }

  function normalizeSmsEstablishment(input) {
    const { schemaVersion, action, logicalOperationId, sourceId, snapshotRevision, messageId, messageRevision, from, until } = input;
    const base = { schemaVersion, action, logicalOperationId, sourceId, snapshotRevision, messageId, messageRevision, from, until };
    if (!closed(input, [...Object.keys(base), 'knowledge']) || schemaVersion !== 1 || !identifier(logicalOperationId)
      || ![sourceId, snapshotRevision, messageId, messageRevision].every(digestId) || !day(from) || from === null
      || !day(until) || until !== null && from >= until) fail('invalid-request', 'Select an exact sent SMS and confirmed contact period.');
    return { ...base, knowledge: normalizeKnowledge(input.knowledge) };
  }

  function normalizeSmsWithdrawal(input) {
    const { schemaVersion, action, logicalOperationId, authorizationId } = input;
    const base = { schemaVersion, action, logicalOperationId, authorizationId };
    if (!closed(input, Object.keys(base)) || schemaVersion !== 1 || !identifier(logicalOperationId) || !identifier(authorizationId)) {
      fail('invalid-request', 'Select an exact pending SMS recipient confirmation.');
    }
    return base;
  }

  function intent(input, runtime) {
    if (!identifier(runtime?.principalId) || typeof runtime.assertCurrent !== 'function') {
      fail('unauthenticated', 'An authenticated Entity operator is required.');
    }
    const canonical = input?.action === 'affiliate' ? normalizeAffiliation(input)
      : ['email-sender', 'email-company'].includes(input?.action) ? normalizeEmailAssociation(input)
        : input?.action === 'quote-issuer' ? normalizeQuote(input)
          : input?.action === 'quote-copy' ? normalizeQuoteCopy(input)
          : input?.action === 'messenger-sender' ? normalizeMessenger(input)
            : input?.action === 'messenger-senders' ? normalizeMessengerBatch(input)
            : input?.action === 'filed-document-issuer' ? normalizeFiledDocument(input)
              : ['sms-correspondent', 'sms-keep-separate', 'sms-withdraw-keep-separate'].includes(input?.action) ? normalizeSms(input)
                : ['contact-assignment', 'contact-assignment-withdraw'].includes(input?.action) ? normalizeContactAssignment(input)
                  : input?.action === 'sms-match-recipients' ? normalizeSmsMatch(input)
                    : ['sms-establish-recipient', 'sms-authorize-recipient'].includes(input?.action) ? normalizeSmsEstablishment(input)
                      : input?.action === 'sms-withdraw-recipient' ? normalizeSmsWithdrawal(input) : normalizeIdentity(input);
    const digest = createHash('sha256').update(JSON.stringify([runtime.principalId, canonical])).digest('hex');
    return { ...canonical, digest };
  }

  function commitAffiliation(db, request) {
    const { personId, personRevision, companyId, companyRevision, relationship, from, until, expectedRevision } = request;
    const exact = db.prepare('SELECT revision FROM entities WHERE entity_id = ? AND kind = ?');
    if (exact.get(personId, 'person')?.revision !== personRevision || exact.get(companyId, 'company')?.revision !== companyRevision) {
      fail('conflict', 'The person or company changed after selection.');
    }
    const affiliationId = request.affiliationId ?? randomUUID();
    const previous = db.prepare(`SELECT revision, person_id, company_id, relationship FROM entity_affiliation_revisions
      WHERE affiliation_id = ? ORDER BY revision DESC LIMIT 1`).get(affiliationId);
    if ((previous?.revision ?? null) !== expectedRevision || (previous && (previous.person_id !== personId
      || previous.company_id !== companyId || previous.relationship !== relationship))) {
      fail('conflict', 'The affiliation changed after selection.');
    }
    const duplicate = db.prepare(`SELECT 1 FROM entity_affiliation_revisions AS candidate
      WHERE candidate.person_id = ? AND candidate.company_id = ? AND candidate.relationship = ?
        AND candidate.from_day IS ? AND candidate.until_day IS ? AND candidate.affiliation_id <> ?
        AND NOT EXISTS (SELECT 1 FROM entity_affiliation_revisions AS newer
          WHERE newer.affiliation_id = candidate.affiliation_id AND newer.revision > candidate.revision)`)
      .get(personId, companyId, relationship, from, until, affiliationId);
    if (duplicate) fail('conflict', 'This affiliation has already been confirmed.');
    const affiliationRevision = (expectedRevision ?? 0) + 1;
    db.prepare(`INSERT INTO entity_affiliation_revisions
      (affiliation_id, revision, person_id, company_id, relationship, from_day, until_day) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(affiliationId, affiliationRevision, personId, companyId, relationship, from, until);
    return Object.freeze({ affiliationId, affiliationRevision, personId, companyId, relationship, from, until });
  }

  const emailTable = company => company ? 'entity_email_company_revisions' : 'entity_email_sender_revisions';
  const commitEmailSender = (db, request) => commitEmailAssociation(db, request, false);

  function commitEmailAssociation(db, request, company) {
    const { sourceExternalId, sourceVersion, outcomeId, noteRevision, entityId, entityRevision, expectedRevision } = request;
    const entity = db.prepare('SELECT revision, kind FROM entities WHERE entity_id = ?').get(entityId);
    const note = readEntityEmailNote(service, request);
    if (note?.current.observedRevision !== noteRevision
      || entity?.revision !== entityRevision || company && entity.kind !== 'company') {
      fail('conflict', 'The selected email evidence or Entity changed.');
    }
    const table = emailTable(company);
    const previous = db.prepare(`SELECT revision FROM ${table}
      WHERE source_external_id = ? AND source_version = ? ORDER BY revision DESC LIMIT 1`).get(sourceExternalId, sourceVersion);
    if ((previous?.revision ?? null) !== expectedRevision) fail('conflict', 'The email association changed after selection.');
    const associationRevision = (expectedRevision ?? 0) + 1;
    db.prepare(`INSERT INTO ${table}
      (source_external_id, source_version, revision, outcome_id, entity_id${company ? ', note_revision' : ''})
      VALUES (?, ?, ?, ?, ?${company ? ', ?' : ''})`)
      .run(sourceExternalId, sourceVersion, associationRevision, outcomeId, entityId, ...(company ? [note.accepted.observedRevision] : []));
    return Object.freeze({ associationRevision, entityId });
  }

  function commitQuote(db, request, proof) {
    const { sourceExternalId, sourceVersion, outcomeId, noteRevision, entityId, entityRevision, expectedRevision,
      attachmentId, attachmentRevision, quoteDate } = request;
    const locator = service.getEmailReaderLocator(sourceExternalId, sourceVersion);
    const graph = locator?.graph;
    if (locator?.status !== 'available' || !graph || graph.mailboxId !== proof?.mailboxId
      || graph.immutableMessageId !== proof?.messageId || attachmentRevision !== proof?.attachmentRevision || !identifier(proof?.attachmentName)
      || readEntityEmailNote(service, request)?.current.observedRevision !== noteRevision
      || db.prepare("SELECT revision FROM entities WHERE entity_id = ? AND kind = 'company'").get(entityId)?.revision !== entityRevision) {
      fail('conflict', 'The selected quote evidence or issuer changed.');
    }
    const previous = db.prepare(`SELECT quote_id, revision, attachment_hash FROM entity_quote_issuer_revisions
      WHERE mailbox_id = ? AND message_id = ? AND attachment_id = ? ORDER BY revision DESC LIMIT 1`)
      .get(graph.mailboxId, graph.immutableMessageId, attachmentId);
    if ((previous?.revision ?? null) !== expectedRevision || (previous?.quote_id ?? null) !== request.quoteId
      || (previous && previous.attachment_hash !== attachmentRevision)) fail('conflict', 'The quote link changed after selection.');
    const quoteId = request.quoteId ?? randomUUID();
    const quoteRevision = (expectedRevision ?? 0) + 1;
    db.prepare(`INSERT INTO entity_quote_issuer_revisions
      (quote_id, revision, company_id, source_external_id, source_version, outcome_id, mailbox_id, message_id, attachment_id, attachment_hash, attachment_name, quote_day)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(quoteId, quoteRevision, entityId, sourceExternalId, sourceVersion,
      outcomeId, graph.mailboxId, graph.immutableMessageId, attachmentId, attachmentRevision, proof.attachmentName, quoteDate);
    return Object.freeze({ quoteId, quoteRevision, entityId });
  }

  const messengerAssociation = `SELECT history_id AS historyId, message_id AS messageId, message_revision AS messageRevision,
    message_day AS date, entity_id AS entityId, revision FROM entity_messenger_sender_revisions`;
  service.getMessengerSenderAssociation = ({ historyId, messageId }) => inspect(db =>
    db.prepare(messengerAssociation + ' WHERE history_id = ? AND message_id = ? ORDER BY revision DESC LIMIT 1').get(historyId, messageId) ?? null);
  service.listEntityMessengerHistory = (entityId, { limit, since, until, sourceOffset = 0 }) => inspect(db => db.prepare(messengerAssociation + ` AS linked
    WHERE entity_id IN (SELECT value FROM json_each(?)) AND NOT EXISTS (SELECT 1 FROM entity_messenger_sender_revisions AS newer
      WHERE newer.history_id = linked.history_id AND newer.message_id = linked.message_id AND newer.revision > linked.revision)
      AND (? IS NULL OR message_day >= ?) AND (? IS NULL OR message_day <= ?)
    ORDER BY message_day DESC, history_id, message_id LIMIT ? OFFSET ?`).all(historyMembers(entityId), since ?? null, since ?? null, until ?? null, until ?? null, limit, sourceOffset));

  function commitMessengerSender(db, request, proof) {
    const { historyId, messageId, messageRevision, entityId, entityRevision, expectedRevision } = request;
    const previous = service.getMessengerSenderAssociation(request);
    if (db.prepare('SELECT revision FROM entities WHERE entity_id = ?').get(entityId)?.revision !== entityRevision
      || (previous?.revision ?? null) !== expectedRevision || (previous && previous.messageRevision !== messageRevision)
      || proof?.historyId !== historyId || proof?.messageId !== messageId || proof?.messageRevision !== messageRevision
      || proof.date === null || !day(proof.date)) {
      fail('conflict', 'The selected Messenger original or sender changed.');
    }
    const associationRevision = (expectedRevision ?? 0) + 1;
    db.prepare(`INSERT INTO entity_messenger_sender_revisions
      (history_id, message_id, message_revision, message_day, entity_id, revision) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(historyId, messageId, messageRevision, proof.date, entityId, associationRevision);
    return Object.freeze({ entityId, associationRevision });
  }

  function commitMessengerBatch(db, request, proofs) {
    const { entityId, entityRevision, historyId, messages } = request;
    const byId = new Map((proofs ?? []).map(proof => [proof.messageId, proof]));
    const linked = messages.map(({ messageId, messageRevision }) => {
      const { associationRevision } = commitMessengerSender(db, {
        entityId, entityRevision, historyId, messageId, messageRevision, expectedRevision: null
      }, byId.get(messageId));
      return { messageId, associationRevision };
    });
    return Object.freeze({ entityId, historyId, linked });
  }

  service.getSmsAssociation = ({ sourceId, messageId }) => inspect(db => db.prepare(`SELECT message_revision AS messageRevision,
    entity_id AS entityId, revision FROM entity_sms_correspondent_revisions
    WHERE source_id = ? AND message_id = ? ORDER BY revision DESC LIMIT 1`).get(sourceId, messageId) ?? null);

  service.listSmsAssociations = (sourceId, messageIds) => messageIds.length === 0 ? [] : inspect(db => db.prepare(`SELECT message_id AS messageId,
    message_revision AS messageRevision, entity_id AS entityId, revision, automatic_basis IS NOT NULL AS automatic
    FROM entity_sms_correspondent_revisions AS linked
    WHERE source_id = ? AND message_id IN (${messageIds.map(() => '?').join(',')}) AND NOT EXISTS (SELECT 1 FROM entity_sms_correspondent_revisions AS newer
      WHERE newer.source_id = linked.source_id AND newer.message_id = linked.message_id AND newer.revision > linked.revision)
    ORDER BY message_id`).all(sourceId, ...messageIds));

  service.listEntitySmsAssociations = (entityId, limit) => inspect(db => db.prepare(`SELECT source_id AS sourceId,
    message_id AS messageId, message_revision AS messageRevision, revision, automatic_basis AS automaticBasis
    FROM entity_sms_correspondent_revisions AS linked WHERE entity_id = ? AND NOT EXISTS (
      SELECT 1 FROM entity_sms_correspondent_revisions AS newer WHERE newer.source_id = linked.source_id
        AND newer.message_id = linked.message_id AND newer.revision > linked.revision)
    ORDER BY source_id, message_id LIMIT ?`).all(entityId, limit));

  const protectionTable = 'entity_sms_protection_revisions';
  const currentProtection = `NOT EXISTS (SELECT 1 FROM ${protectionTable} AS newer
    WHERE newer.source_id = protection.source_id AND newer.message_id = protection.message_id
      AND newer.entity_id = protection.entity_id AND newer.revision > protection.revision)`;
  const protectionFields = 'message_id AS messageId, entity_id AS entityId, revision, decision_id AS decisionId, active';
  service.listSmsMatchProtections = (sourceId, messageIds, entityId = null, includeWithdrawn = false) => {
    if (!messageIds.length) return [];
    const rows = inspect(db => db.prepare(`SELECT ${protectionFields} FROM ${protectionTable} AS protection
      WHERE source_id = ? AND message_id IN (SELECT value FROM json_each(?)) AND (? IS NULL OR entity_id = ?)
        AND ${currentProtection} ${includeWithdrawn ? '' : 'AND active = 1'}
      ORDER BY message_id, entity_id LIMIT 8001`).all(sourceId, JSON.stringify(messageIds), entityId, entityId));
    if (rows.length > 8000) fail('capability-unavailable', 'The retained SMS protection inventory is unavailable.');
    return rows;
  };

  function commitSmsProtection(db, request, proof) {
    const { sourceId, messageId, entityId, entityRevision, messageRevision, expectedRevision, logicalOperationId } = request;
    const active = request.action === 'sms-keep-separate';
    const providerRowKey = proof?.providerRowKey;
    const decisions = service.listSmsMatchProtections(sourceId, [messageId, providerRowKey], entityId, true);
    const previous = selectSmsProtection(decisions, { messageId, providerRowKey });
    const { expectedProtectionId } = request;
    const ambiguousRevision = decisions.length > 1 && decisions.every(decision => decision.revision === expectedRevision);
    if ((expectedProtectionId === undefined ? ambiguousRevision : previous?.decisionId !== expectedProtectionId)
      || proof?.direction !== 'sent' || proof.sourceId !== sourceId || proof.messageId !== messageId
      || proof.messageRevision !== messageRevision || !digestId(providerRowKey)
      || db.prepare('SELECT revision FROM entities WHERE entity_id = ?').get(entityId)?.revision !== entityRevision
      || (previous?.revision ?? null) !== expectedRevision || Boolean(previous?.active) === active
      || active && service.getSmsAssociation(request)?.entityId === entityId) {
      fail('conflict', 'The SMS protection or Entity changed.');
    }
    const protectionRevision = (expectedRevision ?? 0) + 1;
    db.prepare(`INSERT INTO ${protectionTable} (source_id, message_id, entity_id, revision, message_revision, decision_id, active)
      VALUES (?, ?, ?, ?, ?, ?, ?)`).run(sourceId, providerRowKey, entityId, protectionRevision, messageRevision, logicalOperationId, Number(active));
    return Object.freeze({ entityId, protectionRevision, keptSeparate: active });
  }

  function commitSms(db, request, proof) {
    const { sourceId, messageId, messageRevision, entityId, entityRevision, expectedRevision } = request;
    const previous = service.getSmsAssociation(request);
    const providerRowKey = proof?.direction === 'sent' ? proof.providerRowKey : undefined;
    const protection = selectSmsProtection(service.listSmsMatchProtections(sourceId, [messageId, providerRowKey], entityId, true),
      { messageId, providerRowKey });
    if (db.prepare('SELECT revision FROM entities WHERE entity_id = ?').get(entityId)?.revision !== entityRevision
      || (previous?.revision ?? null) !== expectedRevision || (previous && previous.messageRevision !== messageRevision)
      || protection?.active
      || proof?.sourceId !== sourceId || proof.messageId !== messageId || proof.messageRevision !== messageRevision) {
      fail('conflict', 'The selected SMS original or correspondent changed.');
    }
    const associationRevision = (expectedRevision ?? 0) + 1;
    db.prepare(`INSERT INTO entity_sms_correspondent_revisions
      (source_id, message_id, revision, message_revision, entity_id) VALUES (?, ?, ?, ?, ?)`)
      .run(sourceId, messageId, associationRevision, messageRevision, entityId);
    return Object.freeze({ entityId, associationRevision });
  }

  const contactTable = 'entity_contact_assignment_revisions';
  const currentContact = `NOT EXISTS (SELECT 1 FROM ${contactTable} AS newer
    WHERE newer.assignment_id = assigned.assignment_id AND newer.revision > assigned.revision)`;
  const placedContact = `NOT EXISTS (SELECT 1 FROM entity_separation_allocations AS allocation
    WHERE target_kind = 'contact-assignment' AND target_id = assigned.assignment_id
      AND target_role = assigned.role AND target_revision = assigned.revision)`;
  service.listEntityContactAssignments = (entityId, contactKey) => inspect(db => db.prepare(`SELECT assignment_id AS assignmentId,
    revision, from_day AS 'from', until_day AS until FROM ${contactTable} AS assigned
    WHERE entity_id = ? AND contact_key = ? AND withdrawn = 0 AND ${currentContact} AND ${placedContact}
    ORDER BY from_day DESC, assignment_id LIMIT 21`).all(entityId, contactKey));

  service.listEntityContactEvidence = (entityId, limit) => inspect(db => db.prepare(`SELECT assignment_id AS assignmentId,
    revision, role, from_day AS 'from', until_day AS until, evidence_revision AS evidenceRevision, evidence_json AS evidenceJson
    FROM ${contactTable} AS assigned WHERE entity_id = ? AND withdrawn = 0 AND ${currentContact}
    ORDER BY assignment_id LIMIT ?`).all(entityId, limit));

  service.listEntityReviewCorrectionIds = ({ entityId, kind }, limit) => inspect(db => db.prepare(`
    SELECT DISTINCT observation.observation_id AS id
    FROM source_observations AS observation, json_each(observation.entity_refs_json) AS entity
    WHERE observation.source_system = 'command-center' AND observation.source_kind = 'entity-correction'
      AND json_extract(entity.value, '$.kind') = ? AND (json_extract(entity.value, '$.id') = ?
        OR json_extract(entity.value, '$.id') IN (SELECT record_id FROM entity_knowledge_links WHERE entity_id = ?))
    ORDER BY id LIMIT ?
  `).all(kind, entityId, entityId, limit).map(row => row.id));

  service.listApplicableEntityContactAssignments = ({ key, occurredOn, kind, role }) => inspect(db => db.prepare(`SELECT
    assignment_id AS assignmentId, assigned.revision AS assignmentRevision, assigned.entity_id AS entityId,
    entities.revision AS entityRevision, entities.kind, from_day AS 'from', until_day AS until
    FROM ${contactTable} AS assigned JOIN entities ON entities.entity_id = assigned.entity_id
    WHERE contact_key = ? AND identifier_kind = ? AND role = ? AND withdrawn = 0
      AND from_day <= ? AND (until_day IS NULL OR until_day > ?) AND ${currentContact} AND ${placedContact}
    ORDER BY assignment_id LIMIT 101`).all(key, kind, role, occurredOn, occurredOn));

  function prepareAutomaticSms(db, sourceId) {
    const insert = db.prepare(`INSERT INTO entity_sms_correspondent_revisions
      (source_id, message_id, revision, message_revision, entity_id, automatic_basis) VALUES (?, ?, 1, ?, ?, ?)`);
    return (contact, entityId, assignment) => {
      const { messageId, messageRevision } = contact.evidence;
      const automaticBasis = { assignmentId: assignment.assignmentId, assignmentRevision: assignment.assignmentRevision,
        evidenceRevision: contact.evidenceRevision };
      insert.run(sourceId, messageId, messageRevision, entityId, JSON.stringify(automaticBasis));
    };
  }

  const smsAuthorizationTable = 'entity_sms_recipient_authorizations';
  const pendingAuthorizations = `SELECT authorization_id AS authorizationId, operator_id AS operatorId,
    knowledge_json AS knowledgeJson, proof_json AS proofJson, from_day AS 'from', until_day AS until FROM ${smsAuthorizationTable}
    WHERE state = 'pending'`;
  const readAuthorization = ({ knowledgeJson, proofJson, ...row }) => ({ ...row, knowledge: JSON.parse(knowledgeJson), contact: JSON.parse(proofJson) });

  service.listSmsRecipientAuthorizations = ({ key, occurredOn }) => inspect(db => db.prepare(pendingAuthorizations +
    ' AND contact_key = ? AND from_day <= ? AND (until_day IS NULL OR until_day > ?) ORDER BY authorization_id LIMIT 101')
    .all(key, occurredOn, occurredOn).map(readAuthorization));

  service.listPendingSmsRecipientAuthorizations = (operatorId, sourceId) => inspect(db => db.prepare(pendingAuthorizations +
    " AND operator_id = ? AND json_extract(proof_json, '$.evidence.sourceId') = ? ORDER BY authorization_id LIMIT 100")
    .all(operatorId, sourceId).map(readAuthorization));

  function confirmedRecipientOverlap(db, key, from, until) {
    return db.prepare(`SELECT 1 FROM ${contactTable} AS assigned
      WHERE contact_key = ? AND role = 'recipient' AND withdrawn = 0 AND ${currentContact}
        AND (? IS NULL OR from_day < ?) AND (until_day IS NULL OR until_day > ?) LIMIT 1`).get(key, until, until, from);
  }

  service.hasSmsRecipientContactOverlap = ({ contact, from, until }) => inspect(db =>
    Boolean(confirmedRecipientOverlap(db, contact.key, from, until)));

  function pendingRecipientOverlap(db, key, from, until) {
    return db.prepare(`SELECT 1 FROM ${smsAuthorizationTable} WHERE state = 'pending' AND contact_key = ?
      AND (? IS NULL OR from_day < ?) AND (until_day IS NULL OR until_day > ?) LIMIT 1`).get(key, until, until, from);
  }

  function commitSmsAuthorization(db, request, runtime) {
    const contact = runtime.contactProof;
    if (request.snapshotRevision !== runtime.smsMatchProof?.snapshotRevision || !digestId(contact?.key)
      || contact.role !== 'recipient' || !digestId(contact.providerRowKey) || !Number.isSafeInteger(contact.timestamp) || request.sourceId !== contact.evidence.sourceId || request.messageId !== contact.evidence.messageId
      || request.messageRevision !== contact.evidence.messageRevision || service.getSmsAssociation(contact.evidence)
      || contact.occurredOn < request.from || request.until !== null && contact.occurredOn >= request.until) {
      fail('conflict', 'The original recipient evidence changed.');
    }
    const { agentId, vaultId, recordId } = request.knowledge;
    const previous = db.prepare(`SELECT 1 FROM entity_knowledge_links WHERE agent_id = ? AND vault_id = ? AND record_id = ?
      UNION ALL SELECT 1 FROM ${smsAuthorizationTable} WHERE state = 'pending'
        AND json_extract(knowledge_json, '$.agentId') = ? AND json_extract(knowledge_json, '$.vaultId') = ?
        AND json_extract(knowledge_json, '$.recordId') = ? LIMIT 1`).get(agentId, vaultId, recordId, agentId, vaultId, recordId);
    if (previous || pendingRecipientOverlap(db, contact.key, request.from, request.until)
      || confirmedRecipientOverlap(db, contact.key, request.from, request.until)) {
      fail('conflict', 'This record or number already has an overlapping recipient confirmation.');
    }
    const authorizationId = randomUUID();
    const { value: _address, ...proof } = contact;
    db.prepare(`INSERT INTO ${smsAuthorizationTable} (authorization_id, operator_id, contact_key, knowledge_json, proof_json, from_day, until_day, state)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'pending')`).run(authorizationId, runtime.principalId, contact.key,
      JSON.stringify(request.knowledge), JSON.stringify(proof), request.from, request.until);
    return Object.freeze({ authorizationId, state: 'pending' });
  }

  function withdrawSmsAuthorization(db, request, runtime) {
    const changed = db.prepare(`UPDATE ${smsAuthorizationTable} SET state = 'withdrawn'
      WHERE authorization_id = ? AND operator_id = ? AND state = 'pending'`).run(request.authorizationId, runtime.principalId);
    if (changed.changes !== 1) fail('conflict', 'The pending recipient confirmation changed.');
    return Object.freeze({ authorizationId: request.authorizationId, state: 'withdrawn' });
  }

  function commitSmsEstablishment(db, request, runtime) {
    const { smsMatchProof: proof, contactProof: contact } = runtime;
    if (proof?.sourceId !== request.sourceId || proof.snapshotRevision !== request.snapshotRevision
      || contact?.evidence?.messageId !== request.messageId || contact.evidence.messageRevision !== request.messageRevision
      || !isDeepStrictEqual(service.listSmsAssociations(request.sourceId, proof.messageIds), proof.previous)) {
      fail('conflict', 'The selected SMS original or its links changed.');
    }
    if (confirmedRecipientOverlap(db, contact.key, request.from, request.until)
      || pendingRecipientOverlap(db, contact.key, request.from, request.until)) fail('conflict', 'This number already has an overlapping confirmed recipient.');
    const entity = commitIdentity(db, { action: 'establish', knowledge: request.knowledge });
    const assignment = commitContactAssignment(db, {
      ...entity, action: 'contact-assignment', assignmentId: null, expectedRevision: null, evidence: contact.evidence,
      evidenceRevision: contact.evidenceRevision, from: request.from, until: request.until
    }, runtime);
    commitSms(db, { ...request, ...entity, expectedRevision: null }, contact.evidence);
    const insert = prepareAutomaticSms(db, request.sourceId);
    for (const match of proof.matches) insert(match, entity.entityId, assignment);
    return Object.freeze({ ...entity, ...assignment, linked: proof.matches.length + 1, sourceId: request.sourceId,
      snapshotRevision: request.snapshotRevision });
  }

  function commitSmsMatches(db, request, runtime) {
    const proof = runtime.smsMatchProof;
    if (proof?.sourceId !== request.sourceId || proof.snapshotRevision !== request.snapshotRevision) {
      fail('conflict', 'The approved SMS snapshot changed.');
    }
    if (!isDeepStrictEqual(service.listSmsAssociations(request.sourceId, proof.messageIds), proof.previous)
      || !isDeepStrictEqual(service.listSmsMatchProtections(request.sourceId, proof.protectionIds, null, true), proof.protections)
      || proof.assessments.some(({ contact, candidates, authorizations }) => !isDeepStrictEqual(service.listApplicableEntityContactAssignments(contact), candidates)
        || !isDeepStrictEqual(service.listSmsRecipientAuthorizations(contact), authorizations))) {
      fail('conflict', 'A message link or reusable contact changed during matching.');
    }
    const insert = prepareAutomaticSms(db, request.sourceId);
    for (const { contact, link, assignment } of proof.matches) {
      const { messageId } = contact.evidence;
      if (service.getSmsAssociation({ sourceId: request.sourceId, messageId })
        || !isDeepStrictEqual(service.getEntityKnowledgeLink(link.entityId), link)) {
        fail('conflict', 'A message link or reusable contact changed during matching.');
      }
      insert(contact, link.entityId, assignment);
    }
    let created = 0;
    let linked = proof.matches.length;
    for (const { authorization, messages } of proof.establishments) {
      const { authorizationId, contact, from, until, knowledge } = authorization;
      if (service.getSmsAssociation(contact.evidence) || confirmedRecipientOverlap(db, contact.key, from, until)) {
        fail('conflict', 'The authorized recipient evidence or assignment changed.');
      }
      const entity = commitIdentity(db, { action: 'establish', knowledge });
      const assignment = commitContactAssignment(db, { ...entity, action: 'contact-assignment', assignmentId: null,
        expectedRevision: null, evidence: contact.evidence, evidenceRevision: contact.evidenceRevision, from, until },
      { ...runtime, contactProof: contact });
      const updated = db.prepare(`UPDATE ${smsAuthorizationTable} SET state = 'established', entity_id = ?
        WHERE authorization_id = ? AND operator_id = ? AND state = 'pending'`).run(entity.entityId, authorizationId, runtime.principalId);
      if (updated.changes !== 1) fail('conflict', 'The pending recipient confirmation changed.');
      for (const message of messages) insert(message, entity.entityId, assignment);
      created++;
      linked += messages.length;
    }
    return Object.freeze({ sourceId: request.sourceId, snapshotRevision: request.snapshotRevision, ...proof.counts, linked,
      ...(created ? { created } : {}) });
  }

  function commitContactAssignment(db, request, runtime) {
    const { entityId, entityRevision, expectedRevision, action } = request;
    const withdraw = action === 'contact-assignment-withdraw';
    const assignmentId = request.assignmentId ?? randomUUID();
    const previous = db.prepare(`SELECT * FROM ${contactTable} WHERE assignment_id = ? ORDER BY revision DESC LIMIT 1`).get(assignmentId);
    if ((previous?.revision ?? null) !== expectedRevision || (previous && (previous.entity_id !== entityId || previous.withdrawn))
      || db.prepare('SELECT revision FROM entities WHERE entity_id = ?').get(entityId)?.revision !== entityRevision) {
      fail('conflict', 'The selected Entity or contact assignment changed.');
    }
    const proof = runtime.contactProof;
    let record = previous;
    if (!withdraw) {
      if (!digestId(proof?.key) || proof.evidenceRevision !== request.evidenceRevision
        || JSON.stringify(proof.evidence) !== JSON.stringify(request.evidence)
        || (previous && previous.contact_key !== proof.key)
        || proof.occurredOn < request.from || request.until !== null && proof.occurredOn >= request.until) {
        fail('conflict', 'The selected contact evidence or period changed.');
      }
      const duplicate = db.prepare(`SELECT 1 FROM ${contactTable} AS assigned
        WHERE entity_id = ? AND contact_key = ? AND assignment_id <> ? AND withdrawn = 0
          AND (? IS NULL OR from_day < ?) AND (until_day IS NULL OR until_day > ?) AND ${currentContact} LIMIT 1`)
        .get(entityId, proof.key, assignmentId, request.until, request.until, request.from);
      if (duplicate) fail('conflict', 'The Entity already has an overlapping confirmation for this contact.');
      record = { contact_key: proof.key, source_scope: proof.scope, identifier_kind: proof.kind, role: proof.role,
        from_day: request.from, until_day: request.until, evidence_json: JSON.stringify(proof.evidence), evidence_revision: proof.evidenceRevision };
    }
    const assignmentRevision = (expectedRevision ?? 0) + 1;
    db.prepare(`INSERT INTO ${contactTable} (assignment_id, revision, entity_id, contact_key, source_scope, identifier_kind, role,
      from_day, until_day, evidence_json, evidence_revision, operator_id, withdrawn) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(assignmentId, assignmentRevision, entityId, record.contact_key, record.source_scope, record.identifier_kind, record.role,
        record.from_day, record.until_day, record.evidence_json, record.evidence_revision, runtime.principalId, withdraw ? 1 : 0);
    return Object.freeze({ assignmentId, assignmentRevision, entityId, withdrawn: withdraw });
  }

  const filedDocumentAssociation = `SELECT reference_id AS referenceId, revision, topic_id AS topicId, relative_path AS path,
    document_revision AS observedRevision, company_id AS entityId, document_kind AS kind, document_day AS date FROM entity_filed_document_revisions`;
  service.getFiledDocumentAssociation = referenceId => inspect(db => db.prepare(filedDocumentAssociation +
    ' WHERE reference_id = ? ORDER BY revision DESC LIMIT 1').get(referenceId) ?? null);
  service.listEntityFiledDocuments = (entityId, { limit, kind, since, until, currentWork, sourceOffset = 0 }) => inspect(db => db.prepare(filedDocumentAssociation + ` AS linked
    WHERE company_id IN (SELECT value FROM json_each(?)) AND NOT EXISTS (SELECT 1 FROM entity_filed_document_revisions AS newer
      WHERE newer.reference_id = linked.reference_id AND newer.revision > linked.revision)
      AND (? IS NULL OR document_kind = ?)
      AND (? IS NULL OR document_day >= ?) AND (? IS NULL OR document_day <= ?)
    ${currentWork ? `AND EXISTS (SELECT 1 ${currentCommitmentEvidence}
      AND observation.source_kind = 'document' AND observation.external_source_id = linked.reference_id
      AND observation.topic_id = linked.topic_id
      AND json_extract(observation.facts_json, '$.sourceVersion') = linked.document_revision)` : ''}
    ORDER BY document_day DESC, reference_id LIMIT ? OFFSET ?`).all(historyMembers(entityId), kind ?? null, kind ?? null, since ?? null, since ?? null,
      until ?? null, until ?? null, ...(currentWork ? [currentWork.workId ?? null, currentWork.workId ?? null] : []), limit, sourceOffset));

  function commitFiledDocument(db, request, proof) {
    const { topicId, referenceId, path, observedRevision, expectedRevision, documentKind, documentDate } = request;
    const previous = service.getFiledDocumentAssociation(referenceId);
    const source = service.getSourceReference(referenceId);
    if (proof?.referenceId !== referenceId || proof?.observedRevision !== observedRevision
      || source?.sourceKind !== 'document' || source.topicId !== topicId || source.observedRevision !== observedRevision
      || (!request.knowledge && db.prepare("SELECT revision FROM entities WHERE entity_id = ? AND kind = 'company'")
        .get(request.entityId)?.revision !== request.entityRevision)
      || (previous?.revision ?? null) !== expectedRevision || (previous && previous.observedRevision !== observedRevision)) {
      fail('conflict', 'The selected document or issuer changed.');
    }
    const created = request.knowledge && commitIdentity(db, { action: 'establish', knowledge: request.knowledge });
    const entityId = created?.entityId ?? request.entityId;
    const associationRevision = (expectedRevision ?? 0) + 1;
    db.prepare(`INSERT INTO entity_filed_document_revisions
      (reference_id, revision, topic_id, relative_path, document_revision, company_id, document_kind, document_day) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(referenceId, associationRevision, topicId, path, observedRevision, entityId, documentKind, documentDate);
    return Object.freeze({ referenceId, entityId, associationRevision, ...(created ? { entityRevision: created.entityRevision } : {}) });
  }

  function receipt(db, request) {
    const row = db.prepare(`SELECT intent_digest, operation_kind, state, result_identity
      FROM operation_journal WHERE logical_operation_id = ?`).get(request.logicalOperationId);
    if (!row) return null;
    if (row.operation_kind !== kinds[request.action] || row.intent_digest !== request.digest) {
      fail('conflict', 'This Entity operation ID belongs to a different intent.');
    }
    if (row.state !== 'applied') fail('conflict', 'The Entity operation outcome is unavailable.');
    return Object.freeze(JSON.parse(row.result_identity));
  }

  service.reconcileEntityIdentity = (input, runtime) => {
    const request = intent(input, runtime);
    runtime.assertCurrent();
    const result = inspect(db => receipt(db, request));
    runtime.assertCurrent();
    return result;
  };

  const readEmailLink = ({ entityId, sourceExternalId, sourceVersion }, company) => inspect(db => {
    const link = db.prepare(`SELECT sender.entity_id AS entityId, sender.revision AS associationRevision,
        sender.outcome_id AS outcomeId, knowledge.agent_id AS agentId, knowledge.vault_id AS vaultId,
        knowledge.record_id AS recordId, knowledge.record_revision AS recordRevision, knowledge.record_hash AS recordHash,
        entity.kind${company ? ', sender.note_revision AS noteRevision' : ''}
      FROM ${emailTable(company)} AS sender
      JOIN entities AS entity ON entity.entity_id = sender.entity_id
      JOIN entity_knowledge_links AS knowledge
        ON knowledge.entity_id = entity.entity_id AND knowledge.revision = entity.revision AND knowledge.active = 1
      WHERE sender.source_external_id = ? AND sender.source_version = ?
      ORDER BY sender.revision DESC LIMIT 1`).get(sourceExternalId, sourceVersion);
    return link?.entityId === entityId ? Object.freeze(link) : null;
  });

  service.getEntityEmailSender = input => readEmailLink(input, false);
  service.getEntityEmailCompany = input => readEmailLink(input, true);
  const readEmailAssociation = ({ sourceExternalId, sourceVersion }, company) => inspect(db => db.prepare(`
    SELECT entity_id AS entityId, revision FROM ${emailTable(company)}
    WHERE source_external_id = ? AND source_version = ? ORDER BY revision DESC LIMIT 1
  `).get(sourceExternalId, sourceVersion) ?? null);
  service.getEmailSenderAssociation = input => readEmailAssociation(input, false);
  service.getEmailCompanyAssociation = input => readEmailAssociation(input, true);

  const knowledgeLinks = `SELECT entity.entity_id AS entityId, entity.kind, entity.revision AS entityRevision,
      knowledge.agent_id AS agentId, knowledge.vault_id AS vaultId, knowledge.record_id AS recordId,
      knowledge.record_revision AS recordRevision, knowledge.record_hash AS recordHash
    FROM entities AS entity JOIN entity_knowledge_links AS knowledge
      ON knowledge.entity_id = entity.entity_id AND knowledge.revision = entity.revision AND knowledge.active = 1`;
  service.getEntityKnowledgeLink = entityId => inspect(db =>
    db.prepare(knowledgeLinks + ' WHERE entity.entity_id = ?').get(entityId) ?? null);
  service.getEntityKnowledgeRecordStatus = ({ agentId, vaultId, recordId }) => inspect(db => {
    const link = db.prepare(`SELECT entity_id AS entityId, active FROM entity_knowledge_links
      WHERE agent_id = ? AND vault_id = ? AND record_id = ? ORDER BY active DESC LIMIT 1`).get(agentId, vaultId, recordId);
    return { entityId: link?.active ? link.entityId : null, ...(link && !link.active ? { previouslyLinked: true } : {}) };
  });
  service.getEntityByKnowledgeRecord = scope => service.getEntityKnowledgeRecordStatus(scope).entityId;
  service.listEntityKnowledgeLinks = limit => inspect(db =>
    db.prepare(knowledgeLinks + ' ORDER BY entity.entity_id LIMIT ?').all(limit));
  service.hasEntityKnowledgeHistory = (entityId, { agentId, vaultId, recordId }) => inspect(db => Boolean(db.prepare(`
    SELECT 1 FROM entity_knowledge_links WHERE entity_id = ? AND agent_id = ? AND vault_id = ? AND record_id = ? LIMIT 1
  `).get(entityId, agentId, vaultId, recordId)));
  service.listEntityAffiliations = (entityId, limit = 24) => inspect(db => db.prepare(`
    SELECT affiliation_id AS affiliationId, revision, person_id AS personId, company_id AS companyId,
      relationship AS kind, from_day AS "from", until_day AS until
    FROM entity_affiliation_revisions AS affiliation
    WHERE (person_id IN (SELECT value FROM json_each(?)) OR company_id IN (SELECT value FROM json_each(?))) AND NOT EXISTS (
      SELECT 1 FROM entity_affiliation_revisions AS newer
      WHERE newer.affiliation_id = affiliation.affiliation_id AND newer.revision > affiliation.revision)
    ORDER BY from_day DESC, affiliation_id LIMIT ?
  `).all(historyMembers(entityId), historyMembers(entityId), limit));

  const emailSentDay = alias => `SELECT CASE WHEN COUNT(*) = 1 AND MIN(firstDay) = MAX(lastDay) THEN MAX(lastDay) END
    FROM (${emailReaderGraphAnchors(`email_reader_locator_prefix(${alias}.sourceExternalId, ${alias}.sourceVersion)`)})`;
  const emailSlotResolved = (alias, role, company = '0') => `NOT EXISTS (SELECT 1 FROM entity_separation_allocations AS slot
    WHERE slot.target_kind = 'source-role' AND slot.target_role = '${role}' AND slot.target_revision = ${alias}.revision
      AND slot.target_id = entity_email_slot_id(${alias}.sourceExternalId, ${alias}.sourceVersion, ${alias}.quoteId, ${company}))`;
  const sameEmail = (left, right) => `${left}.sourceExternalId = ${right}.sourceExternalId AND ${left}.sourceVersion = ${right}.sourceVersion`;
  const messageRows = ({ company, currentWork, includeQuoteContext, includeCompany }) => `SELECT 'message' AS kind, (
      SELECT CASE WHEN COUNT(*) = 1 AND MIN(firstDay) = MAX(lastDay) THEN MAX(lastDay) END
      FROM (${emailReaderGraphAnchors('email_reader_locator_prefix(sender.source_external_id, sender.source_version)')})
    ) AS date, NULL AS quoteId, sender.revision AS revision,
      sender.source_external_id AS sourceExternalId, sender.source_version AS sourceVersion, sender.outcome_id AS outcomeId,
      NULL AS label, sender.entity_id AS entityId, NULL AS documentRevision
      ${includeQuoteContext ? ', 0 AS quoteContext' : ''}
      ${includeCompany ? company ? ', 1 AS companyEmail, sender.note_revision AS noteRevision' : ', 0 AS companyEmail, NULL AS noteRevision' : ''}
    FROM ${emailTable(company)} AS sender
    WHERE sender.entity_id IN (SELECT value FROM json_each(?)) AND NOT EXISTS (SELECT 1 FROM ${emailTable(company)} AS newer
      WHERE newer.source_external_id = sender.source_external_id AND newer.source_version = sender.source_version AND newer.revision > sender.revision)
    ${currentWork ? `AND EXISTS (SELECT 1 ${currentCommitmentEvidence}
      AND observation.source_kind = 'email' AND observation.external_source_id = sender.source_external_id
      AND json_extract(observation.facts_json, '$.sourceVersion') = sender.source_version)` : ''}`;

  service.listEntityEmailHistory = (entityId, { kind, since, until, limit, currentWork, sourceOffset = 0,
    includeQuoteContext = false, includeCompany = false }) => inspect(db => {
    const options = { currentWork, includeQuoteContext, includeCompany };
    const distinct = includeQuoteContext && includeCompany ? `WHERE companyEmail = 0 OR NOT EXISTS (
      SELECT 1 FROM history AS sender WHERE sender.kind = 'message' AND sender.companyEmail = 0
        AND ${sameEmail('sender', 'link')} AND ${emailSlotResolved('sender', 'sender')})` : '';
    const quoteContextRows = `UNION ALL
      SELECT 'message', (${emailSentDay('witness')}), quoteId, revision, sourceExternalId, sourceVersion,
        outcomeId, NULL, entityId, NULL, 1${includeCompany ? ', 0, NULL' : ''}
      FROM (
        SELECT quote.*, row_number() OVER (PARTITION BY sourceExternalId, sourceVersion ORDER BY quoteId) AS witnessOrder
        FROM history AS quote WHERE quote.kind = 'quote' AND ${emailSlotResolved('quote', 'document-issuer')}
          AND NOT EXISTS (SELECT 1 FROM visible AS direct WHERE direct.kind = 'message' AND ${sameEmail('direct', 'quote')}
            AND (${includeCompany ? `(direct.companyEmail = 1 AND ${emailSlotResolved('direct', 'business-company', '1')}) OR
              (direct.companyEmail = 0 AND ${emailSlotResolved('direct', 'sender')})` : emailSlotResolved('direct', 'sender')}))
      ) AS witness WHERE witnessOrder = 1`;
    const members = historyMembers(entityId);
    const messageParameters = [members, ...(currentWork ? [currentWork.workId ?? null, currentWork.workId ?? null] : [])];
    return db.prepare(`WITH history AS (
      ${messageRows({ ...options, company: false })}
      ${includeCompany ? `UNION ALL ${messageRows({ ...options, company: true })}` : ''}
      UNION ALL
      SELECT 'quote', quote.quote_day, quote.quote_id, quote.revision, quote.source_external_id, quote.source_version,
        quote.outcome_id, quote.attachment_name, quote.company_id, quote.attachment_hash
        ${includeQuoteContext ? ', 0' : ''}${includeCompany ? ', 0, NULL' : ''}
      FROM entity_quote_issuer_revisions AS quote
      WHERE quote.company_id IN (SELECT value FROM json_each(?)) AND NOT EXISTS (SELECT 1 FROM entity_quote_issuer_revisions AS newer
        WHERE newer.quote_id = quote.quote_id AND newer.revision > quote.revision)
    ), visible AS (SELECT * FROM history AS link ${distinct})
    SELECT * FROM (SELECT * FROM visible ${includeQuoteContext ? quoteContextRows : ''})
    WHERE (? IS NULL OR kind = ?) AND (? IS NULL OR date >= ?) AND (? IS NULL OR date <= ?)
    ORDER BY date DESC, quoteId, sourceExternalId, sourceVersion${includeCompany ? ', companyEmail' : ''} LIMIT ? OFFSET ?`)
      .all(...messageParameters, ...(includeCompany ? messageParameters : []), members,
        kind ?? null, kind ?? null, since ?? null, since ?? null, until ?? null, until ?? null, limit, sourceOffset);
  });

  service.getEntityQuote = ({ entityId, quoteId }) => inspect(db => {
    const quote = db.prepare(`SELECT quote_id AS quoteId, revision AS quoteRevision, company_id AS entityId,
        source_external_id AS sourceExternalId, source_version AS sourceVersion, outcome_id AS outcomeId,
        mailbox_id AS mailboxId, message_id AS messageId, attachment_id AS attachmentId,
        attachment_hash AS attachmentRevision, quote_day AS quoteDate
      FROM entity_quote_issuer_revisions WHERE quote_id = ? ORDER BY revision DESC LIMIT 1`).get(quoteId);
    return quote?.entityId === entityId ? quote : null;
  });

  service.getOutlookQuoteAssociation = ({ mailboxId, immutableMessageId }, attachmentId) => inspect(db => db.prepare(`
    SELECT quote_id AS quoteId, revision, company_id AS entityId, quote_day AS quoteDate
    FROM entity_quote_issuer_revisions WHERE mailbox_id = ? AND message_id = ? AND attachment_id = ?
    ORDER BY revision DESC LIMIT 1
  `).get(mailboxId, immutableMessageId, attachmentId) ?? null);

  function commitIdentity(db, request) {
    const { kind, agentId, vaultId, recordId, revision, hash } = request.knowledge;
    if (db.prepare(`SELECT 1 FROM entity_knowledge_links
      WHERE agent_id = ? AND vault_id = ? AND record_id = ? AND (active = 1 OR entity_id IS NOT ?)
      LIMIT 1`).get(agentId, vaultId, recordId, request.entityId ?? null)) {
      fail('conflict', 'This Knowledge record already belongs to an Entity link or its history.');
    }
    const entityId = request.entityId ?? randomUUID();
    const entityRevision = request.expectedRevision === undefined ? 1 : request.expectedRevision + 1;
    if (request.action === 'establish') {
      db.prepare('INSERT INTO entities (entity_id, kind, revision) VALUES (?, ?, ?)').run(entityId, kind, entityRevision);
    } else {
      const result = db.prepare('UPDATE entities SET revision = ? WHERE entity_id = ? AND kind = ? AND revision = ?')
        .run(entityRevision, entityId, kind, request.expectedRevision);
      if (result.changes !== 1) fail('conflict', 'The Entity changed after it was selected.');
      const link = db.prepare('UPDATE entity_knowledge_links SET active = NULL WHERE entity_id = ? AND revision = ? AND active = 1')
        .run(entityId, request.expectedRevision);
      if (link.changes !== 1) fail('conflict', 'The current Knowledge link changed.');
    }
    db.prepare(`INSERT INTO entity_knowledge_links (entity_id, revision, agent_id, vault_id, record_id, record_revision, record_hash, active)
      VALUES (?, ?, ?, ?, ?, ?, ?, 1)`).run(entityId, entityRevision, agentId, vaultId, recordId, revision, hash);
    return Object.freeze({ entityId, entityRevision, kind });
  }

  const quoteCopyReceipts = `SELECT logical_operation_id AS groupingId,
    json_extract(result_identity, '$.entityId') AS entityId, json_extract(result_identity, '$.quoteId') AS quoteId,
    json_extract(result_identity, '$.quoteRevision') AS quoteRevision,
    json_extract(result_identity, '$.referenceId') AS referenceId,
    json_extract(result_identity, '$.associationRevision') AS associationRevision,
    json_extract(result_identity, '$.decision') AS decision, rowid AS sequence
    FROM operation_journal WHERE operation_kind = 'entity.quote-copy.v1' AND state = 'applied'`;
  service.listQuoteCopyDecisions = referenceIds => {
    if (!referenceIds.length) return [];
    return inspect(db => db.prepare(`WITH decisions AS (${quoteCopyReceipts}), latest AS (
      SELECT *, ROW_NUMBER() OVER (PARTITION BY referenceId, associationRevision ORDER BY sequence DESC) AS position
      FROM decisions WHERE referenceId IN (SELECT value FROM json_each(?))
    )
    SELECT groupingId, entityId, quoteId, quoteRevision, referenceId, associationRevision, decision
    FROM latest WHERE position = 1 AND decision = 'group'
      AND EXISTS (SELECT 1 FROM entity_quote_issuer_revisions AS quote WHERE quote.quote_id = latest.quoteId
        AND quote.company_id = latest.entityId AND quote.revision = latest.quoteRevision
        AND NOT EXISTS (SELECT 1 FROM entity_quote_issuer_revisions AS newer
          WHERE newer.quote_id = quote.quote_id AND newer.revision > quote.revision))`).all(JSON.stringify(referenceIds)));
  };

  function commitQuoteCopy(db, request, proof) {
    const { entityId, entityRevision, quoteId, quoteRevision, referenceId, associationRevision, decision, expectedGroupingId } = request;
    const quote = service.getEntityQuote({ entityId, quoteId });
    const file = service.getFiledDocumentAssociation(referenceId);
    const isGroup = decision === 'group';
    if (db.prepare("SELECT revision FROM entities WHERE entity_id = ? AND kind = 'company'").get(entityId)?.revision !== entityRevision
      || quote?.quoteRevision !== quoteRevision || file?.revision !== associationRevision || file.kind !== 'quote' || file.entityId !== entityId
      || service.isEntitySlotUnresolved(slots.document(file)) || service.isEntitySlotUnresolved(slots.email(quote))
      || isGroup && (!isDeepStrictEqual(proof?.quote, quote) || !isDeepStrictEqual(proof?.file, file)
        || file.observedRevision !== quote.attachmentRevision)) {
      fail('conflict', 'The exact quote or filed copy changed.');
    }
    const latest = db.prepare(`SELECT * FROM (${quoteCopyReceipts}) WHERE referenceId = ? AND associationRevision = ?
      ORDER BY sequence DESC LIMIT 1`).get(referenceId, associationRevision);
    const current = latest?.decision === 'group' ? latest : null;
    if (isGroup ? current && current.quoteRevision === service.getEntityQuote({ entityId, quoteId: current.quoteId })?.quoteRevision
      : current?.groupingId !== expectedGroupingId || current?.quoteId !== quoteId || current?.quoteRevision !== quoteRevision) {
      fail('conflict', 'The grouping decision changed.');
    }
    return Object.freeze({ entityId, quoteId, quoteRevision, referenceId, associationRevision, decision,
      groupingId: request.logicalOperationId });
  }

  service.commitEntityIdentity = (input, runtime) => {
    const request = intent(input, runtime);
    return mutate(null, db => {
      runtime.assertCurrent();
      const previous = receipt(db, request);
      if (previous) return previous;
      const result = request.action === 'affiliate' ? commitAffiliation(db, request)
        : ['email-sender', 'email-company'].includes(request.action) ? commitEmailAssociation(db, request, request.action === 'email-company')
          : request.action === 'quote-issuer' ? commitQuote(db, request, runtime.quoteProof)
            : request.action === 'quote-copy' ? commitQuoteCopy(db, request, runtime.quoteCopyProof)
            : request.action === 'messenger-sender' ? commitMessengerSender(db, request, runtime.messengerProof)
              : request.action === 'messenger-senders' ? commitMessengerBatch(db, request, runtime.messengerProofs)
              : request.action === 'filed-document-issuer' ? commitFiledDocument(db, request, runtime.filedDocumentProof)
                : request.action === 'sms-correspondent' ? commitSms(db, request, runtime.smsProof)
                  : ['sms-keep-separate', 'sms-withdraw-keep-separate'].includes(request.action) ? commitSmsProtection(db, request, runtime.smsProof)
                  : ['contact-assignment', 'contact-assignment-withdraw'].includes(request.action) ? commitContactAssignment(db, request, runtime)
                    : request.action === 'sms-match-recipients' ? commitSmsMatches(db, request, runtime)
                      : request.action === 'sms-establish-recipient' ? commitSmsEstablishment(db, request, runtime)
                        : request.action === 'sms-authorize-recipient' ? commitSmsAuthorization(db, request, runtime)
                          : request.action === 'sms-withdraw-recipient' ? withdrawSmsAuthorization(db, request, runtime) : commitIdentity(db, request);
      const at = new Date().toISOString();
      db.prepare(`INSERT INTO operation_journal (logical_operation_id, transport_request_id, intent_digest, operation_kind,
        state, result_status, result_identity, created_at, updated_at) VALUES (?, ?, ?, ?, 'applied', 'applied', ?, ?, ?)`)
        .run(request.logicalOperationId, request.logicalOperationId, request.digest, kinds[request.action], JSON.stringify(result), at, at);
      runtime.assertCurrent();
      return result;
    });
  };
  return { commitEmailSender };
}
