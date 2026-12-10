import { createHash } from 'node:crypto';
import { projectAuthorizedEntityClaims } from './entity-claim-projection.mjs';
import { sourceError } from './errors.mjs';

const maxBindings = 24;
const maxSourceHistoryRows = 48;
const maxPageSize = 12;
const evidenceKinds = new Set(['message', 'quote', 'invoice', 'receipt', 'note']);
const historySources = new Set(['email', 'filed-documents', 'messenger', 'sms']);
export const hiddenSourceErrors = new Set(['source-recovery', 'not-found', 'conflict', 'capability-unavailable', 'ENOENT', 'EACCES', 'unsafe-path']);
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const id = value => typeof value === 'string' && value.length > 0 && value.length <= 300;
const closed = (value, keys) => value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).every(key => keys.includes(key));
const sha = value => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
const historyError = () => sourceError('invalid-request', 'Invalid bounded Entity history request.');
const unavailable = () => sourceError('not-found', 'The original is unavailable.');

function identityKey(entity) {
  if (!closed(entity, ['kind', 'agentId', 'vaultId', 'recordId']) || !['person', 'company'].includes(entity.kind) || !id(entity.agentId)
      || !id(entity.vaultId) || !id(entity.recordId)) throw historyError();
  return [entity.kind, entity.agentId, entity.vaultId, entity.recordId];
}

// Bindings come from the Source Service's trusted provider, never from the
// caller. A native evidence hash alone cannot create or select a binding.
function validOriginal(binding) {
  if (binding.sourceKind === 'knowledge') {
    return id(binding.evidencePath) && binding.topicId === undefined && binding.referenceId === undefined && binding.path === undefined;
  }
  return [undefined, 'note', 'document'].includes(binding.sourceKind) && id(binding.path)
    && id(binding.topicId) && id(binding.referenceId) && binding.evidencePath === undefined;
}

function originalRequest(binding) {
  const { topicId, referenceId, path, sourceKind } = binding;
  return { topicId, referenceId, path, observedRevision: 'sha256:' + binding.evidenceSha256,
    ...(sourceKind ? { sourceKind } : {}) };
}

const day = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/u.test(value)
  && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;

function validIdentityDetails(binding) {
  const aliases = binding.aliases ?? [];
  const relationships = binding.relationships ?? [];
  return Array.isArray(aliases) && aliases.length <= 8 && aliases.every(id)
    && Array.isArray(relationships) && relationships.length <= 6 && relationships.every(item =>
      closed(item, ['kind', 'label', 'from', 'until']) && ['employment', 'represents', 'contact'].includes(item.kind)
      && id(item.label) && (item.from === null || day(item.from)) && (item.until === null || day(item.until))
      && !(item.from && item.until && item.from >= item.until));
}

function admitBinding(binding, entityKey) {
  if (!binding || JSON.stringify(identityKey(binding.entity)) !== JSON.stringify(entityKey)
      || !id(binding.id) || !id(binding.recordId) || !sha(binding.recordHash)
      || !sha(binding.evidenceSha256)
      || !validOriginal(binding) || !validIdentityDetails(binding) || !evidenceKinds.has(binding.kind)
      || !Number.isSafeInteger(binding.startLine) || !Number.isSafeInteger(binding.endLine)
      || binding.startLine < 1 || binding.endLine < binding.startLine
      || (binding.date !== null && (typeof binding.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/u.test(binding.date)
        || !Number.isFinite(Date.parse(binding.date)) || new Date(binding.date).toISOString().slice(0, 10) !== binding.date))
      || typeof binding.label !== 'string' || binding.label.length < 1 || binding.label.length > 200) {
    throw sourceError('capability-unavailable', 'The Entity history bindings are unavailable.');
  }
  return { ...binding };
}

function compareRows(a, b) {
  if (a.date !== b.date) return (b.date ?? '').localeCompare(a.date ?? '');
  return a.id.localeCompare(b.id, 'en');
}

function confirmedCoverage(source, rows, limited = false, partial = false) {
  if (partial && !rows.length) {
    return { source, scope: 'unknown', reason: 'source-unavailable', ...(limited ? { limited: true } : {}) };
  }
  const dates = rows.flatMap(row => row.date ? [row.date] : []).sort();
  return { source, visibleCount: rows.length, from: dates[0] ?? null, through: dates.at(-1) ?? null,
    scope: 'confirmed-links', ...(limited ? { limited: true } : {}), ...(partial ? { partialOriginals: true } : {}) };
}

function filedCopy({ filedDocument, label, date }) {
  return { filedDocument, label, date };
}

function groupNativeFiledCopies(rows) {
  const groups = new Map();
  const visible = [];
  for (const { documentRevision, originalAttachmentKey, ...row } of rows) {
    if (!originalAttachmentKey) {
      visible.push(row);
      continue;
    }
    const key = JSON.stringify([row.filedDocument.entityId, row.kind, originalAttachmentKey]);
    const group = groups.get(key);
    if (group) {
      (group.filedCopies ??= []).push(filedCopy(row));
    } else {
      groups.set(key, row);
      visible.push(row);
    }
  }
  return visible;
}

function groupQuoteCopies(emailRows, filedRows, listQuoteCopies) {
  const quotes = emailRows.filter(row => row.kind === 'quote' && row.email.quoteId);
  const filedQuotes = filedRows.filter(row => row.kind === 'quote');
  const decisions = listQuoteCopies && quotes.length && filedQuotes.length
    ? listQuoteCopies(filedQuotes.map(row => row.filedDocument.referenceId)) : [];
  const grouped = new Set();
  const choices = new Map();
  const copies = new Map();
  for (const row of filedQuotes) {
    const { referenceId, associationRevision, entityId } = row.filedDocument;
    const decision = decisions.find(record => record.referenceId === referenceId && record.associationRevision === associationRevision);
    const exact = quotes.filter(quote => quote.email.entityId === entityId && typeof row.documentRevision === 'string'
      && quote.documentRevision === row.documentRevision);
    for (const quote of exact) {
      const copy = filedCopy(row);
      if (decision?.quoteId === quote.email.quoteId && decision.quoteRevision === quote.email.quoteRevision) {
        if (!copies.has(quote.id)) copies.set(quote.id, []);
        copies.get(quote.id).push({ ...copy, groupingId: decision.groupingId });
        grouped.add(row.id);
      } else if (!decision && listQuoteCopies && exact.length === 1) {
        if (!choices.has(quote.id)) choices.set(quote.id, []);
        choices.get(quote.id).push(copy);
      }
    }
  }
  return [
    ...emailRows.map(({ documentRevision, ...row }) => ({ ...row,
      ...(copies.has(row.id) ? { filedCopies: copies.get(row.id) } : {}),
      ...(choices.has(row.id) ? { copyCandidates: choices.get(row.id) } : {})
    })),
    ...groupNativeFiledCopies(filedRows.filter(row => !grouped.has(row.id)))
  ];
}

function hasExactEvidence(result, binding, entity) {
  return result?.agentId === entity[1] && result.vaultId === entity[2]
    && result.record?.id === binding.recordId && result.record.hash === binding.recordHash
    && Array.isArray(result.evidence) && result.evidence.some(item =>
      (binding.evidencePath === undefined || item.path === binding.evidencePath) && item.sha256 === binding.evidenceSha256 && item.start_line === binding.startLine && item.end_line === binding.endLine);
}

export async function prepareBoundEntityEvidence(binding, { entity: scope, assertCurrent, readKnowledge, readRetainedEvidence, prepareOriginal }) {
  const entity = identityKey(scope);
  const admitted = admitBinding(binding, entity);
  const { agentId, vaultId } = scope;
  assertCurrent();
  const native = await readKnowledge(Object.freeze({ agentId, vaultId, recordId: binding.recordId }), assertCurrent, admitted);
  assertCurrent();
  if (!hasExactEvidence(native, admitted, entity)) return null;
  if (binding.sourceKind === 'knowledge') {
    if (typeof readRetainedEvidence !== 'function') return null;
    const data = await readRetainedEvidence({ agentId, vaultId, recordId: binding.recordId,
      path: binding.evidencePath, sha256: binding.evidenceSha256, startLine: binding.startLine, endLine: binding.endLine });
    assertCurrent();
    if (typeof data?.text !== 'string' || data.nextCursor || data.range?.startLine !== binding.startLine
      || data.range.endLine !== binding.endLine || Buffer.byteLength(data.text) > 256 * 1024) return null;
    return { retainedText: data.text, assertCurrent, close() {} };
  }
  let lease;
  try {
    lease = await prepareOriginal(originalRequest(binding), assertCurrent);
    const content = lease.note.bytes ?? lease.note.text;
    const hash = createHash('sha256').update(content).digest('hex');
    if (hash !== binding.evidenceSha256 || (!Buffer.isBuffer(content) && binding.endLine > content.split(/\r?\n/u).length)) return null;
    assertCurrent();
    const proof = lease;
    lease = undefined;
    return proof;
  } catch (error) {
    if (!hiddenSourceErrors.has(error?.code)) throw error;
    return null;
  } finally { lease?.close(); }
}

export async function readBoundEntityHistory(options) {
  return readHistoryWindow(options, options.input.cursor?.sourceOffset ?? 0);
}

async function readHistoryWindow(options, sourceOffset, assertPreviousWindow) {
  const { input, assertCurrent, loadBindings, readKnowledge, assertKnowledgeCurrent, readRetainedEvidence, prepareOriginal,
    listRelatedWork, prepareEmailHistory, prepareMessengerHistory, messengerCoverageReason, prepareFiledDocuments, prepareSmsHistory,
    prepareCommitments, listQuoteCopies, retainCatalogVisibility = false, authorizedEntities = [input.entity],
    showBindingIdentityDetails = () => true, publish } = options;
  const result = value => publish ? publish(value) : value;
  if (!closed(input, ['entity', 'limit', 'cursor', 'originalId', 'workId', 'claimScope', 'filter'])) throw historyError();
  const entity = identityKey(input?.entity);
  const opening = input.originalId !== undefined;
  const openingWork = input.workId !== undefined;
  const limit = input.limit ?? maxPageSize;
  const offset = input.cursor?.offset ?? 0;
  const { kind, since, until, source } = input.filter ?? {};
  if (input.filter !== undefined && (!closed(input.filter, ['kind', 'since', 'until', 'source'])
    || (kind !== undefined && !evidenceKinds.has(kind)) || (since !== undefined && !day(since))
    || (until !== undefined && !day(until)) || (since && until && since > until)
    || (source !== undefined && (!historySources.has(source) || !prepareEmailHistory))
    || opening || openingWork)) throw historyError();
  const sourceWindow = source !== undefined;
  const includesSource = name => !sourceWindow || source === name;
  const matchesFilter = row => (!kind || row.kind === kind) && (!since || row.date >= since)
    && (!until || row.date && row.date <= until);
  const showOriginalGaps = !kind && !since && !until;
  const filteredSourceRows = read => sourceWindow && read && !showOriginalGaps
    ? { rows: read.rows.filter(matchesFilter), limited: read.limited } : read;
  const cursorKeys = sourceWindow ? ['snapshot', 'offset', 'sourceOffset'] : ['snapshot', 'offset'];
  if (!Number.isInteger(limit) || limit < 1 || limit > maxPageSize
      || !Number.isInteger(offset) || offset < 0
      || (sourceWindow ? offset > maxSourceHistoryRows
        : offset >= maxBindings * authorizedEntities.length + [prepareEmailHistory, prepareMessengerHistory, prepareFiledDocuments, prepareSmsHistory].filter(Boolean).length * maxSourceHistoryRows)
      || !Number.isSafeInteger(sourceOffset) || sourceOffset < 0 || sourceOffset % maxSourceHistoryRows !== 0
      || (input.cursor !== undefined && (!closed(input.cursor, cursorKeys) || !sha(input.cursor.snapshot)
        || (sourceWindow ? input.cursor.sourceOffset !== sourceOffset : offset < 1)))
      || (openingWork && (!id(input.workId) || opening || input.cursor !== undefined || input.limit !== undefined || input.claimScope !== undefined))
      || (opening && (!id(input.originalId) || input.cursor !== undefined || input.limit !== undefined || input.claimScope !== undefined))) {
    throw historyError();
  }

  assertCurrent();
  const supplied = await loadBindings(Object.freeze({ ...input.entity }), assertCurrent);
  assertCurrent();
  if (!Array.isArray(supplied) || supplied.length > maxBindings * authorizedEntities.length) {
    throw sourceError('capability-unavailable', 'The Entity history bindings are unavailable.');
  }
  const scopes = new Set(authorizedEntities.map(scope => JSON.stringify(identityKey(scope))));
  const bindings = supplied.map(binding => {
    const key = identityKey(binding.entity);
    if (!scopes.has(JSON.stringify(key))) throw unavailable();
    return admitBinding(binding, key);
  });
  if (new Set(bindings.map(binding => binding.id)).size !== bindings.length) {
    throw sourceError('capability-unavailable', 'The Entity history bindings are unavailable.');
  }

  const leases = [];
  let emailHistory;
  let smsHistory;
  let messengerHistory;
  let filedDocumentHistory;
  let commitments;
  const close = () => { for (const { lease } of leases) lease.close(); };
  const currentlyVisible = () => leases.filter(({ lease }) => {
    try {
      lease.assertCurrent();
      return true;
    } catch (error) {
      if (!hiddenSourceErrors.has(error?.code)) throw error;
      return false;
    }
  });
  let retained = false;
  try {
    for (const binding of bindings) {
      if (opening && binding.id !== input.originalId) continue;
      const lease = await prepareBoundEntityEvidence(binding, { entity: binding.entity, assertCurrent, readKnowledge, prepareOriginal,
        readRetainedEvidence: typeof assertKnowledgeCurrent === 'function' ? readRetainedEvidence : undefined });
      if (lease) leases.push({ binding, lease });
    }

    if (retainCatalogVisibility) {
      retained = true;
      return { isVisible: () => currentlyVisible().length > 0, close };
    }
    // Advance source pages over the same bounded link windows for every date
    // and kind filter. Apply those filters only after verifying originals.
    const query = sourceWindow ? { sourceOffset } : { kind, since, until };
    if (!opening && !openingWork && prepareEmailHistory) {
      emailHistory = await prepareEmailHistory({ ...query, limit: includesSource('email') ? maxSourceHistoryRows + 1 : 0 });
    }
    if (!opening && !openingWork && prepareMessengerHistory && includesSource('messenger')) {
      messengerHistory = await prepareMessengerHistory({ ...query, kind, limit: maxSourceHistoryRows });
    }
    if (!opening && !openingWork && prepareFiledDocuments && includesSource('filed-documents')) {
      filedDocumentHistory = await prepareFiledDocuments({ ...query, limit: maxSourceHistoryRows });
    }
    if (!opening && !openingWork && prepareSmsHistory && includesSource('sms')) {
      smsHistory = await prepareSmsHistory({ ...query, kind, since, until, limit: maxSourceHistoryRows });
    }
    if (!opening && prepareCommitments) commitments = await prepareCommitments(input.workId);
    await assertKnowledgeCurrent?.();
    const visible = currentlyVisible();
    assertCurrent();
    if (opening) {
      const original = visible[0];
      if (!original) throw unavailable();
      const { startLine, endLine } = original.binding;
      if (original.lease.retainedText !== undefined) return result({ schemaVersion: 1, text: original.lease.retainedText, startLine, endLine });
      if (Buffer.isBuffer(original.lease.note.bytes)) {
        return result({ schemaVersion: 1, document: originalRequest(original.binding) });
      }
      const text = original.lease.note.text.split(/\r?\n/u).slice(startLine - 1, endLine).join('\n');
      if (Buffer.byteLength(text) > 256 * 1024) throw unavailable();
      return result({ schemaVersion: 1, text, startLine, endLine });
    }

    const admitted = visible.map(({ binding }) => {
      let claim = binding.claim;
      if (claim && authorizedEntities.length > 1) {
        const lineage = id => digest([identityKey(binding.entity), id]);
        claim = { ...claim, lineageId: lineage(claim.lineageId),
          ...(claim.targetLineageId === undefined ? {} : { targetLineageId: lineage(claim.targetLineageId) }) };
      }
      return { id: binding.id, date: binding.date, kind: binding.kind, label: binding.label,
        recordId: binding.recordId, recordHash: binding.recordHash,
        startLine: binding.startLine, endLine: binding.endLine, claim };
    }).sort(compareRows);
    const filedDocuments = filteredSourceRows(filedDocumentHistory?.read());
    const confirmedReferences = new Set(filedDocuments?.rows.map(row => row.filedDocument.referenceId));
    const duplicateBindings = new Set(visible.filter(({ binding }) => binding.sourceKind === 'document' &&
      confirmedReferences.has(binding.referenceId)).map(({ binding }) => binding.id));
    const rows = admitted.filter(row => !sourceWindow && !duplicateBindings.has(row.id) && matchesFilter(row))
      .map(({ claim: _protectedClaim, ...row }) => row);
    const claims = input.claimScope === undefined ? undefined : projectAuthorizedEntityClaims(admitted, input.claimScope);
    const currentCommitments = commitments?.read();
    const currentIds = new Set(currentCommitments?.rows.map(item => item.loopId));
    const related = listRelatedWork?.(visible.map(({ binding }) => binding))?.filter(item => !currentIds.has(item.loopId));
    if (openingWork) {
      const work = currentCommitments?.rows[0] ?? related?.find(item => item.loopId === input.workId);
      if (!work) throw sourceError('not-found', 'The related work is unavailable.');
      return result({ schemaVersion: 1, work });
    }
    const identityBindings = visible.filter(({ binding }) => showBindingIdentityDetails(binding));
    const identityDetails = {
      aliases: [...new Set(identityBindings.flatMap(({ binding }) => binding.aliases ?? []))],
      relationships: [
        ...identityBindings.flatMap(({ binding }) => (binding.relationships ?? []).map(item => ({ ...item, bindingId: binding.id }))),
        ...(emailHistory?.relationships() ?? [])
      ]
    };
    const email = filteredSourceRows(emailHistory?.read());
    const emailRows = email?.rows ?? [];
    if (sourceWindow) {
      rows.push(...emailRows.map(({ documentRevision, ...row }) => row),
        ...(filedDocuments?.rows ?? []).map(({ documentRevision, originalAttachmentKey, ...row }) => row));
    } else {
      rows.push(...groupQuoteCopies(emailRows, filedDocuments?.rows ?? [], listQuoteCopies));
    }
    const messenger = filteredSourceRows(messengerHistory?.());
    const sms = smsHistory?.();
    if (!kind || kind === 'message') rows.push(...(messenger?.rows ?? []));
    rows.push(...(sms?.rows ?? []));
    rows.sort(compareRows);
    // A filtered gap could reveal the date or kind of an unreadable original.
    const coverage = emailHistory || prepareMessengerHistory || filedDocuments || prepareSmsHistory ? [
      messenger ? confirmedCoverage('messenger', messenger.rows, messenger.limited, showOriginalGaps && messenger.partial)
        : { source: 'messenger', scope: 'unknown', ...(messengerCoverageReason ? { reason: messengerCoverageReason } : {}) },
      confirmedCoverage('filed-documents', [
        ...(filedDocuments?.rows ?? []),
        ...visible.filter(({ binding }) => !sourceWindow && binding.sourceKind === 'document' && !duplicateBindings.has(binding.id)
          && matchesFilter(binding))
          .map(({ binding }) => binding)
      ], filedDocuments?.limited, showOriginalGaps && filedDocuments?.partial),
      sms ? { ...confirmedCoverage('sms', sms.rows, sms.limited), retainedSearch: sms.retainedSearch,
        ...(sms.partialProviderWindow ? { partialProviderWindow: true } : {}) }
        : { source: 'sms', scope: 'unknown', reason: prepareSmsHistory ? 'source-unavailable' : 'not-configured' },
      email ? confirmedCoverage('email', emailRows, email.limited, showOriginalGaps && email.partial) : { source: 'email', scope: 'unknown' }
    ].filter(entry => includesSource(entry.source)) : undefined;
    const snapshot = digest([entity, kind, since, until, rows, claims, related, identityDetails, email?.limited, coverage,
      currentCommitments, ...(sourceWindow ? [source, sourceOffset] : [])]);
    if (input.cursor && input.cursor.snapshot !== snapshot) {
      throw sourceError('conflict', 'Entity history changed. Refresh to continue.');
    }
    const sourceHasMore = sourceWindow && coverage?.[0]?.limited === true;
    if (input.cursor && offset === rows.length && sourceHasMore) {
      const [previous, readPrevious] = {
        email: [email, () => filteredSourceRows(emailHistory.read())],
        'filed-documents': [filedDocuments, () => filteredSourceRows(filedDocumentHistory.read())],
        messenger: [messenger, () => filteredSourceRows(messengerHistory())],
        sms: [sms, () => smsHistory()]
      }[source];
      const { cursor: _cursor, ...nextInput } = input;
      const priorDigest = digest(previous);
      return await readHistoryWindow({ ...options, input: nextInput }, sourceOffset + maxSourceHistoryRows, () => {
        if (digest(readPrevious()) !== priorDigest) throw sourceError('conflict', 'Entity history changed. Refresh to continue.');
      });
    }
    if (offset > rows.length) throw historyError();
    const next = offset + limit;
    assertPreviousWindow?.();
    return result({ schemaVersion: 1, rows: rows.slice(offset, next), identityDetails, ...(related === undefined ? {} : { relatedWork: related }), ...(claims === undefined ? {} : { claims }),
      ...(!sourceWindow && email?.limited ? { historyTruncated: true } : {}),
      ...(currentCommitments ? { currentCommitments: currentCommitments.rows, ...(currentCommitments.limited ? { commitmentsLimited: true } : {}) } : {}),
      ...(coverage ? { coverage } : {}),
      cursor: next < rows.length || sourceHasMore
        ? { snapshot, offset: Math.min(next, rows.length), ...(sourceWindow ? { sourceOffset } : {}) } : null });
  } finally {
    commitments?.close();
    filedDocumentHistory?.close();
    emailHistory?.close();
    if (!retained) close();
  }
}
