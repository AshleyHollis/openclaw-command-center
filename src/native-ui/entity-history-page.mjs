import { readNativeDocument } from './note-read.mjs';
import { createEntityConfirmation } from './entity-confirmation.mjs';
import { createSmsRecipientEstablishment } from './sms-recipient-establishment.mjs';
import { readVerifiedOutlookAttachment } from './outlook-attachment.mjs';
import { createEntityContactReview } from './entity-contact-review.mjs';
import { createEntityReviewComposer } from './entity-review-composer.mjs';
import { nativeWorkboardCardTarget } from './conversation-plan.mjs';

const categories = { message: 'Message', quote: 'Quote', invoice: 'Invoice', receipt: 'Receipt', note: 'Note' };
const sourceNames = { messenger: 'Messenger', 'filed-documents': 'Filed documents', sms: 'SMS', email: 'Retained email and quote Notes' };

/** Mount with an owner-authorized entity list and a request-scoped history reader. */
export function mountEntityHistory(container, { entities, initialEntityId, read, claimScope, signal, refreshCatalog, readDocument, readEmail, readMessenger, openImportedMessage, readFiledDocument, readSms, reviewSms, openWorkboard, entityListTruncated, catalogSearch, catalogQuery, pagedSearch, focusChooser, confirmation, reviewComposer, confirmQuoteCopy }) {
  const document = container.ownerDocument;
  const lifetime = new AbortController();
  const active = signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal;
  const element = (tag, text) => {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    return node;
  };
  const button = label => {
    const node = element('button', label);
    node.type = 'button';
    return node;
  };

  const chooser = element('select');
  chooser.disabled = !entities.length;
  const choiceLabel = element('label', 'Person or company ');
  choiceLabel.append(chooser);
  if (catalogQuery && entities.length) {
    const placeholder = element('option', 'Choose a search result');
    placeholder.value = '';
    placeholder.disabled = true;
    chooser.append(placeholder);
  }
  for (const [index, choice] of entities.entries()) {
    const disambiguate = pagedSearch || entities.some(other => other !== choice && other.label === choice.label);
    const text = disambiguate ? choice.label + ' · ' + (choice.entityId?.slice(-8) ?? 'Record ' + choice.entity.recordId.slice(-12)) : choice.label;
    const option = element('option', text);
    option.value = String(index);
    chooser.append(option);
  }
  const initialIndex = initialEntityId ? entities.findIndex(item => item.entityId === initialEntityId) : -1;
  if (initialIndex >= 0) chooser.value = String(initialIndex);
  else if (catalogQuery) chooser.value = '';

  const filters = element('form');
  filters.setAttribute('aria-label', 'History filters');
  Object.assign(filters.style, { display: 'flex', flexWrap: 'wrap', alignItems: 'end', gap: '0.5rem 0.75rem' });
  const labelControl = (title, control) => {
    const label = element('label', title);
    Object.assign(label.style, { display: 'grid', gap: '0.25rem', maxWidth: '100%' });
    control.style.minWidth = '0';
    label.append(control);
    return label;
  };
  const kind = element('select');
  const all = element('option', 'All types');
  all.value = '';
  kind.append(all);
  for (const [value, label] of Object.entries(categories)) {
    const option = element('option', label);
    option.value = value;
    kind.append(option);
  }
  const source = element('select');
  for (const [value, label] of [['', 'All sources'], ...Object.entries(sourceNames)]) {
    const option = element('option', label);
    option.value = value;
    source.append(option);
  }
  const since = element('input'); since.type = 'date';
  const until = element('input'); until.type = 'date';
  const apply = button('Apply filters'); apply.type = 'submit';
  filters.append(labelControl('Source', source), labelControl('Type', kind),
    labelControl('From', since), labelControl('Through', until), apply);

  const status = element('p');
  status.setAttribute('role', 'status');
  const list = element('ol');
  const browseSms = button('Link retained SMS');
  const smsPanel = element('section');
  smsPanel.setAttribute('aria-label', 'Review retained SMS');
  const more = button('Load more');
  const refresh = button('Refresh history');
  const identityDetails = element('section');
  identityDetails.setAttribute('aria-label', 'Entity names and relationships');
  const topologyReview = element('div');
  const claims = element('section');
  claims.setAttribute('aria-label', 'Protected claims');
  const work = element('section');
  work.setAttribute('aria-label', 'Commitments and related work');
  const coverage = element('section');
  coverage.setAttribute('aria-label', 'Source coverage');
  const original = element('section');
  original.setAttribute('aria-label', 'Original citation');
  original.tabIndex = -1;
  original.style.overflowWrap = 'anywhere';
  const entityConfirmation = confirmation && createEntityConfirmation({
    document, entities, signal: active, catalogueLimited: Boolean(entityListTruncated || catalogQuery), ...confirmation,
    onConfirmed: message => confirmation.onConfirmed(message, selected()?.entityId)
  });
  container.replaceChildren(element('h1', 'Entity history'), ...(entityConfirmation ? [entityConfirmation.panel] : []),
    ...(catalogSearch ? [catalogSearch] : []), choiceLabel, refresh, filters, status, identityDetails, topologyReview, claims, work, coverage, list, more, original,
    ...(reviewSms ? [browseSms, smsPanel] : []));

  let originalUrl;
  const clearOriginal = () => {
    if (originalUrl) URL.revokeObjectURL(originalUrl);
    originalUrl = undefined;
    original.replaceChildren();
  };
  let viewGeneration = 0;
  let reviewGeneration = 0;
  let originalGeneration = 0;
  let cursor = null;
  let filter;
  let loading = false;
  const current = generation => !active.aborted && generation === viewGeneration;
  const selected = () => {
    const choice = chooser.value === '' ? undefined : entities[Number(chooser.value)];
    return choice && (choice.entityId ? { entityId: choice.entityId } : { entity: choice.entity });
  };

  if (reviewSms) {
    let smsGeneration = 0;
    const resetSms = () => {
      smsGeneration++;
      smsPanel.replaceChildren();
      browseSms.disabled = !confirmation.canWrite();
    };
    chooser.addEventListener('change', resetSms, { signal: active });
    resetSms();
    async function showSms(offset, notice, snapshotRevision) {
      const entity = selected()?.entityId ? entities[Number(chooser.value)] : undefined;
      if (!confirmation.canWrite()) return;
      const generation = ++smsGeneration;
      const live = () => !active.aborted && smsGeneration === generation && confirmation.canWrite();
      const progress = element('p', 'Reading retained SMS…');
      progress.setAttribute('role', 'status');
      smsPanel.replaceChildren(element('h2', entity ? 'Retained SMS for ' + entity.label : 'Retained SMS'), progress);
      try {
        const page = await reviewSms.list(offset, snapshotRevision, entity?.entityId);
        if (!live()) return;
        progress.textContent = notice ?? (page.items.length
          ? entity ? 'Choose an SMS to review its link.' : 'Choose a sent SMS to review a new recipient.'
          : 'This retained page has no eligible SMS.');
        if (page.window.pageLimitReached || page.window.offset > 0) {
          smsPanel.append(element('p', 'Only a portion of the original search results is retained.'));
        }
        if (reviewSms.request && page.sourceId && page.snapshotRevision) {
          const match = button('Match sent SMS across Entities');
          const matchHint = element('p', 'Match the approved snapshot against confirmed recipient numbers for all Entities.');
          let matchingIntent;
          match.addEventListener('click', async () => {
            if (!live() || match.disabled) return;
            matchingIntent ??= { action: 'sms-match-recipients', logicalOperationId: crypto.randomUUID(),
              sourceId: page.sourceId, snapshotRevision: page.snapshotRevision };
            match.disabled = true;
            progress.textContent = 'Matching sent SMS…';
            try {
              const result = await reviewSms.request('command-center.v1.entity-identity.confirm', matchingIntent);
              if (!live()) return;
              if (result?.snapshotRevision !== page.snapshotRevision || !Number.isSafeInteger(result.linked)) {
                throw new Error('Matching receipt unavailable.');
              }
              const summary = [
                ...(result.created ? [result.created + (result.created === 1 ? ' new Entity' : ' new Entities')] : []),
                result.linked + ' linked',
                result.alreadyLinked + ' already linked',
                result.unmatched + ' unmatched',
                (result.needsReview + result.unavailable) + ' unresolved',
                result.notEligible + ' skipped'
              ].join(' · ');
              if (result.created) {
                confirmation.onConfirmed(summary, entity?.entityId);
              } else {
                void showSms(offset, summary, page.snapshotRevision);
                void load();
              }
            } catch (error) {
              if (!live()) return;
              if (['invalid-request', 'conflict', 'capability-unavailable', 'unauthenticated'].includes(error?.code)) {
                progress.textContent = 'The source or a link changed. Reopen the retained page before matching again.';
              } else {
                progress.textContent = 'The matching outcome is unknown.';
                match.textContent = 'Retry the same SMS match';
                match.disabled = false;
              }
            }
          }, { signal: active });
          smsPanel.append(matchHint, match);
        }
        if (page.pendingRecipients?.length && reviewSms.request) {
          const pending = element('ul');
          for (const item of page.pendingRecipients) {
            const row = element('li', 'Knowledge record ' + item.recordId.slice(-12) + ' · from ' + item.from
              + (item.until ? ' until ' + item.until : ' onward'));
            const remove = button('Withdraw future matching');
            let intent;
            remove.addEventListener('click', async () => {
              if (!live() || remove.disabled) return;
              remove.disabled = true;
              intent ??= { action: 'sms-withdraw-recipient', logicalOperationId: crypto.randomUUID(), authorizationId: item.authorizationId };
              try {
                const receipt = await reviewSms.request('command-center.v1.entity-identity.confirm', intent);
                if (!live()) return;
                if (receipt?.authorizationId !== item.authorizationId || receipt.state !== 'withdrawn') throw new Error();
                void showSms(offset, 'Recipient confirmation withdrawn.', page.snapshotRevision);
              } catch (error) {
                if (!live()) return;
                if (error?.code === 'conflict') void showSms(offset, 'The recipient confirmation already changed.', page.snapshotRevision);
                else { remove.disabled = false; remove.textContent = 'Retry the same withdrawal'; }
              }
            }, { signal: active });
            row.append(remove);
            pending.append(row);
          }
          smsPanel.append(element('h3', 'Confirmed for future matching'), pending);
        }
        const messages = element('ul');
        const review = element('div');
        let reviewed;
        for (const item of page.items) {
          const description = (item.direction === 'sent' ? 'Sent' : 'Received') + ' · ' + new Date(item.timestamp).toISOString()
            + ' · ' + (item.address || 'Unknown correspondent');
          const entry = element('li', description + (item.automatic ? ' · Matched recipient' : '') + (item.keptSeparate ? ' · Kept separate' : ''));
          if (item.excerpt) entry.append(element('p', item.excerpt));
          if (entity) {
            const choose = button(item.associationRevision ? 'Review existing link' : 'Review link');
            choose.disabled = !item.address?.trim();
            choose.addEventListener('click', () => {
              if (!live()) return;
              const { sourceId, messageId, messageRevision, associationRevision } = item;
              const intent = { schemaVersion: 1, action: 'sms-correspondent', logicalOperationId: crypto.randomUUID(),
                entityId: entity.entityId, entityRevision: entity.entityRevision, sourceId, messageId, messageRevision, expectedRevision: associationRevision };
              reviewed = intent;
              const reviewing = () => live() && reviewed === intent;
              const confirm = button('Confirm SMS link');
              confirm.disabled = Boolean(item.keptSeparate);
              const summary = item.keptSeparate ? 'This SMS is kept separate from ' + entity.label + '.'
                : (associationRevision ? 'Replace the existing SMS link with ' : 'Link the selected SMS to ') + entity.label + '.';
              review.replaceChildren(element('p', summary + ' ' + description), ...(item.excerpt ? [element('p', item.excerpt)] : []), confirm);
              if (item.canKeepSeparate && reviewSms.request) {
                const change = button(item.keptSeparate ? 'Withdraw keep-separate decision' : 'Keep separate from ' + entity.label);
                let protectionIntent;
                change.addEventListener('click', async () => {
                  if (!reviewing() || change.disabled) return;
                  change.disabled = true;
                  confirm.disabled = true;
                  protectionIntent ??= { ...intent, action: item.keptSeparate ? 'sms-withdraw-keep-separate' : 'sms-keep-separate',
                    logicalOperationId: crypto.randomUUID(), expectedRevision: item.protectionRevision ?? null,
                    ...(item.protectionId ? { expectedProtectionId: item.protectionId } : {}) };
                  try {
                    const receipt = await reviewSms.request('command-center.v1.entity-identity.confirm', protectionIntent);
                    if (!reviewing()) return;
                    if (receipt?.entityId !== entity.entityId || receipt.keptSeparate !== !item.keptSeparate
                      || !Number.isSafeInteger(receipt.protectionRevision)) throw new Error('Protection receipt unavailable.');
                    void showSms(offset, receipt.keptSeparate ? 'SMS kept separate.' : 'Keep-separate decision withdrawn.', page.snapshotRevision);
                  } catch (error) {
                    if (!reviewing()) return;
                    if (['conflict', 'invalid-request'].includes(error?.code)) {
                      void showSms(offset, 'The SMS decision changed. Review the current page.', page.snapshotRevision);
                    } else {
                      change.disabled = false;
                      change.textContent = 'Retry the same SMS decision';
                      progress.textContent = 'The decision outcome is unknown.';
                    }
                  }
                }, { signal: active });
                review.append(change);
                if (item.keptSeparate) change.focus();
              }
              if (reviewSms.request) review.append(createEntityContactReview({ document, signal: active, entity,
                isCurrent: reviewing, request: reviewSms.request, evidence: { sourceKind: 'sms', sourceId, messageId, messageRevision } }));
              if (!confirm.disabled) confirm.focus();
              confirm.addEventListener('click', async () => {
                if (!reviewing() || confirm.disabled) return;
                confirm.disabled = true;
                try {
                  await reviewSms.confirm(intent);
                  if (reviewing()) {
                    resetSms();
                    void load();
                    browseSms.focus();
                    smsPanel.append(element('p', 'SMS link confirmed.'));
                  }
                } catch (error) {
                  if (!reviewing()) return;
                  if (['conflict', 'not-found', 'invalid-request', 'capability-unavailable'].includes(error?.code)) {
                    progress.textContent = 'The source or link changed. Reopen the retained page and review it again.';
                  } else {
                    progress.textContent = 'The confirmation outcome is unknown.';
                    confirm.textContent = 'Retry the same confirmation';
                    confirm.disabled = false;
                  }
                }
              }, { signal: active });
            }, { signal: active });
            entry.append(choose);
          }
          if (reviewSms.request && page.snapshotRevision && item.direction === 'sent'
            && !item.associationRevision && /^\+[1-9]\d{1,14}$/u.test(item.address)) {
            const create = button('Review a new recipient');
            create.addEventListener('click', () => {
              if (!live()) return;
              const selection = {};
              reviewed = selection;
              review.replaceChildren(createSmsRecipientEstablishment({ document, signal: active, request: reviewSms.request,
                current: () => live() && reviewed === selection, page, item, onSaved(receipt) {
                  if (receipt.state === 'pending') void showSms(offset, 'Recipient confirmed for future matching.', page.snapshotRevision);
                  else confirmation.onConfirmed(`Recipient confirmed and ${receipt.linked} sent SMS linked.`, receipt.entityId);
                } }));
            }, { signal: active });
            entry.append(create);
          }
          messages.append(entry);
        }
        smsPanel.append(messages, review);
        if (page.nextOffset !== null) {
          const next = button('Next retained SMS');
          next.addEventListener('click', () => void showSms(page.nextOffset, undefined, page.snapshotRevision), { signal: active });
          smsPanel.append(next);
        }
      } catch (error) {
        if (live()) progress.textContent = error?.code === 'conflict'
          ? 'The retained SMS changed. Reopen the review to start again.'
          : 'The retained SMS page is unavailable.';
      }
    }
    browseSms.addEventListener('click', () => void showSms(0), { signal: active });
  }

  function renderEmail(row, result, currentOpening) {
    const retained = element('pre', result.retainedNote.text);
    retained.style.whiteSpace = 'pre-wrap';
    const details = [element('h2', row.label)];
    if (result.original?.status === 'available') {
      const text = element('pre', result.original.text);
      text.style.whiteSpace = 'pre-wrap';
      details.push(element('h3', result.original.subject || 'Original email'), text);
    } else details.push(element('p', 'The original Outlook email is unavailable.'));
    details.push(element('h3', 'Retained Note'), retained);
    if (result.quote) {
      const getFile = button('Get quote attachment');
      getFile.addEventListener('click', async () => {
        if (!currentOpening()) return;
        getFile.disabled = true;
        status.textContent = 'Checking quote attachment…';
        try {
          const file = await readVerifiedOutlookAttachment(byteOffset => readEmail({ ...row.email, byteOffset }), currentOpening);
          if (!file || !currentOpening()) return;
          originalUrl = URL.createObjectURL(file.blob);
          const download = element('a', 'Save ' + file.name);
          download.href = originalUrl;
          download.download = file.name;
          getFile.replaceWith(download);
          download.focus();
          status.textContent = '';
        } catch {
          if (currentOpening()) {
            status.textContent = 'The quote attachment is unavailable.';
            getFile.disabled = false;
          }
        }
      }, { signal: active });
      details.push(getFile);
    }
    original.replaceChildren(...details);
  }

  async function open(row) {
    const generation = viewGeneration;
    const opening = ++originalGeneration;
    const entity = selected();
    if (!entity || !current(generation)) return;
    clearOriginal();
    status.textContent = 'Opening original…';
    try {
      const currentOpening = () => current(generation) && opening === originalGeneration;
      const result = row.email ? await readEmail({ ...row.email, includeOriginal: true })
        : row.messenger ? await readMessenger(row.messenger)
          : row.sms ? await readSms(row.sms)
            : row.filedDocument ? await readFiledDocument(row.filedDocument) : await read({ ...entity, originalId: row.id });
      if (!currentOpening()) return;
      if (row.email) {
        renderEmail(row, result, currentOpening);
        status.textContent = '';
        original.focus();
        return;
      }
      if (row.messenger) {
        const text = element('pre', result.text);
        text.style.whiteSpace = 'pre-wrap';
        const sent = element('time', result.timestamp);
        sent.dateTime = result.timestamp;
        original.replaceChildren(element('h2', result.author), sent, text);
        if (openImportedMessage && Number.isSafeInteger(result.position) && result.position >= 0) {
          const imported = button('Open in Imported History');
          imported.addEventListener('click', () => {
            if (currentOpening()) openImportedMessage({ historyId: row.messenger.historyId,
              messageId: row.messenger.messageId, position: String(result.position) });
          }, { signal: active });
          original.append(imported);
        }
        original.focus();
        status.textContent = '';
        return;
      }
      if (row.sms) {
        const { timestamp, direction, address, text } = result.original;
        const sent = element('time', new Date(timestamp).toISOString());
        sent.dateTime = sent.textContent;
        const body = element('pre', text ?? 'Message text unavailable.');
        body.style.whiteSpace = 'pre-wrap';
        original.replaceChildren(element('h2', row.label), sent,
          element('p', (direction === 'sent' ? 'To ' : 'From ') + (address ?? 'unknown')), body);
        original.focus();
        status.textContent = '';
        return;
      }
      if (result.document) {
        if (!readDocument) throw new Error('Original document is unavailable.');
        const { bytes } = await readDocument(result.document);
        if (!current(generation) || opening !== originalGeneration) return;
        originalUrl = URL.createObjectURL(bytes);
        const download = element('a', 'Download original');
        download.href = originalUrl;
        download.download = result.document.path.split('/').at(-1);
        original.replaceChildren(element('h2', row.label), download);
        status.textContent = '';
        original.focus();
        return;
      }
      const source = element('pre', result.text);
      source.style.whiteSpace = 'pre-wrap';
      const range = result.startLine === result.endLine ? 'Line ' + result.startLine
        : 'Lines ' + result.startLine + '–' + result.endLine;
      original.replaceChildren(element('h2', row.label), element('p', range), source);
      status.textContent = '';
      original.focus();
    } catch {
      if (current(generation) && opening === originalGeneration) status.textContent = 'The original is unavailable.';
    }
  }

  async function openWork(item) {
    const generation = viewGeneration;
    const opening = ++originalGeneration;
    const entity = selected();
    if (!entity || !current(generation)) return;
    clearOriginal();
    status.textContent = 'Opening related work…';
    try {
      const result = await read({ ...entity, workId: item.loopId });
      if (!current(generation) || opening !== originalGeneration) return;
      const { title, state, dueAt, dueDate, dueTimeZone, workboard, filedDocument } = result.work;
      const due = dueAt || (dueDate ? dueDate + (dueTimeZone ? ' (' + dueTimeZone + ')' : '') : null);
      original.replaceChildren(element('h2', title), element('p', 'Open Loop · ' + state),
        ...(due ? [element('p', 'Due ' + due)] : []),
        ...(workboard ? [element('p', workboard.availability === 'available'
          ? 'Workboard · ' + workboard.status : 'Workboard status unavailable')] : []));
      if (filedDocument) {
        const source = button('Open filed original');
        source.addEventListener('click', () => void open({ filedDocument, label: title }), { signal: active });
        original.append(source);
      }
      if (workboard?.availability === 'available' && openWorkboard) {
        const link = button('Open Workboard card');
        link.addEventListener('click', () => {
          if (!current(generation) || opening !== originalGeneration) return;
          try { openWorkboard(workboard); }
          catch { status.textContent = 'The Workboard card is unavailable.'; }
        }, { signal: active });
        original.append(link);
      }
      status.textContent = '';
      original.focus();
    } catch {
      if (current(generation) && opening === originalGeneration) status.textContent = 'The related work is unavailable.';
    }
  }
  function quoteCopyControl(quote, copy) {
    if (!quote.email || !confirmQuoteCopy) return null;
    const { entityId, quoteId, quoteRevision } = quote.email;
    const issuer = entities.find(entity => entity.entityId === entityId);
    if (!issuer) return null;
    const { referenceId, associationRevision } = copy.filedDocument;
    const decision = copy.groupingId ? 'separate' : 'group';
    const control = button(decision === 'group' ? 'Confirm same original' : 'Show separately');
    control.setAttribute('aria-label', control.textContent + ' for ' + copy.label);
    let intent;
    control.addEventListener('click', async () => {
      const generation = viewGeneration;
      if (!current(generation) || control.disabled) return;
      intent ??= { schemaVersion: 1, action: 'quote-copy', logicalOperationId: crypto.randomUUID(),
        entityId, entityRevision: issuer.entityRevision, quoteId, quoteRevision, referenceId, associationRevision,
        decision, expectedGroupingId: copy.groupingId ?? null };
      control.disabled = true;
      let timeout;
      try {
        const expiry = new Promise((_, reject) => {
          timeout = setTimeout(() => reject(new Error('Copy confirmation response timed out.')), 30_000);
        });
        await Promise.race([confirmQuoteCopy(intent), expiry]);
        if (!current(generation)) return;
        await load();
        if (current(generation + 1)) {
          if (!status.textContent) status.textContent = decision === 'group' ? 'Quote copies grouped.' : 'Quote copies shown separately.';
          refresh.focus();
        }
      } catch {
        if (!current(generation)) return;
        control.disabled = false;
        control.textContent = 'Retry the same copy decision';
        control.setAttribute('aria-label', control.textContent + ' for ' + copy.label);
        status.textContent = 'The copy decision could not be confirmed.';
      } finally { clearTimeout(timeout); }
    }, { signal: active });
    return control;
  }

  function render(row) {
    const item = element('li');
    const time = row.date ? element('time', row.date) : element('span', 'Date unknown');
    if (row.date) time.dateTime = row.date;
    const action = button('Open original');
    action.setAttribute('aria-label', 'Open original for ' + row.label);
    action.addEventListener('click', () => void open(row), { signal: active });
    item.append(time, element('span', ' · ' + categories[row.kind] + ' · ' + row.label + ' '), action);
    if (row.filedCopies?.length || confirmQuoteCopy && row.copyCandidates?.length) {
      const copies = element('ul');
      for (const copy of row.filedCopies ?? []) {
        const link = element('li', copy.label + (copy.date && copy.date !== row.date ? ' · ' + copy.date : '') + ' ');
        const openCopy = button('Open filed copy');
        openCopy.setAttribute('aria-label', 'Open filed copy ' + copy.label);
        openCopy.addEventListener('click', () => void open(copy), { signal: active });
        link.append(openCopy);
        const control = quoteCopyControl(row, copy);
        if (control) link.append(' ', control);
        copies.append(link);
      }
      if (confirmQuoteCopy) for (const copy of row.copyCandidates ?? []) {
        const control = quoteCopyControl(row, copy);
        if (!control) continue;
        const candidate = element('li', 'Possible filed copy · ' + copy.label + ' ');
        candidate.append(control);
        copies.append(candidate);
      }
      if (copies.childElementCount) item.append(copies);
    }
    return item;
  }

  function renderIdentity(details) {
    identityDetails.replaceChildren();
    if (details?.aliases.length) identityDetails.append(element('p', 'Also known as ' + details.aliases.join(', ')));
    if (details?.relationships.length) {
      const history = element('ul');
      for (const item of details.relationships) {
        const kind = item.kind === 'employment' ? 'Employment' : item.kind === 'represents' ? 'Representation' : item.kind;
        const row = element('li', kind + ' · ' + item.label + (item.from ? ' · From ' + item.from : ' · Start date unknown')
          + (item.until ? ' · Ends before ' + item.until : ''));
        if (item.bindingId) {
          const evidence = button('Open relationship evidence');
          evidence.addEventListener('click', () => void open({ id: item.bindingId, label: item.label }), { signal: active });
          row.append(' ', evidence);
        }
        const edit = entityConfirmation?.affiliationEditControl?.(item);
        if (edit) row.append(' ', edit);
        history.append(row);
      }
      identityDetails.append(element('h2', 'Relationship history'), history);
    }
  }

  function renderClaims(projection) {
    claims.replaceChildren();
    if (!projection) return;
    const facts = element('ul');
    for (const item of projection.current) {
      const markers = [item.kind === 'correction' ? 'user corrected' : 'source asserted',
        item.preferred ? 'preferred for ' + projection.purpose : '', item.conflicting ? 'conflicting' : ''].filter(Boolean);
      facts.append(element('li', item.field + ' · ' + item.value + ' (' + markers.join(', ') + ')'));
    }
    if (facts.childElementCount) claims.append(element('h2', 'Current claims'), facts);
    if (projection.history?.length) {
      const details = element('details');
      details.append(element('summary', 'Claim history'));
      const history = element('ul');
      const unknownDates = new Set((projection.uncertainty ?? []).map(item => item.lineageId));
      for (const item of projection.history) {
        const origin = item.kind === 'correction' ? 'User correction' : item.kind === 'preference' ? 'User preference' : 'Source assertion';
        const entry = element('li', origin + ' · ' + item.field + (item.value ? ' · ' + item.value : '')
          + (unknownDates.has(item.lineageId) ? ' · Effective date unknown' : item.from ? ' · Effective ' + item.from : ''));
        const action = button('Open claim evidence');
        action.addEventListener('click', () => void open({ id: item.bindingId, label: origin + ' · ' + item.field }), { signal: active });
        entry.append(' ', action);
        history.append(entry);
      }
      details.append(history);
      claims.append(details);
    }
  }

  async function load(append = false) {
    if (active.aborted || (append && (loading || !cursor))) return;
    const generation = ++viewGeneration;
    const entity = selected();
    source.disabled = !entity?.entityId;
    if (source.disabled && filter?.source) {
      source.value = '';
      const { source: _source, ...otherFilters } = filter;
      filter = Object.keys(otherFilters).length ? otherFilters : undefined;
    }
    const continuation = append ? cursor : null;
    loading = true;
    cursor = null;
    more.hidden = !append;
    more.disabled = true;
    clearOriginal();
    entityConfirmation?.clearAffiliationEdit?.();
    if (!append) {
      reviewGeneration++;
      list.replaceChildren();
      identityDetails.replaceChildren();
      topologyReview.replaceChildren();
      claims.replaceChildren();
      work.replaceChildren();
      coverage.replaceChildren();
    }
    if (!entity) {
      status.textContent = catalogQuery
        ? entities.length ? 'Choose a person or company to open their history.' : 'No confirmed people or companies on this page.'
        : 'No entities are available.';
      loading = false;
      return;
    }
    status.textContent = 'Loading history…';
    try {
      const page = await read({ ...entity, limit: 12, ...(continuation ? { cursor: continuation } : {}),
        ...(claimScope ? { claimScope } : {}), ...(filter ? { filter } : {}) });
      if (!current(generation)) return;
      list.append(...page.rows.map(render));
      renderIdentity(page.identityDetails);
      if (!append && reviewComposer && entity.entityId) {
        const reviewView = reviewGeneration;
        const composer = createEntityReviewComposer({ document, entities, entityId: entity.entityId, resolution: page.resolution,
          catalogueLimited: Boolean(entityListTruncated || catalogQuery),
          signal: active, ...reviewComposer, current: () => !active.aborted && reviewView === reviewGeneration && reviewComposer.canWrite() });
        if (composer) topologyReview.append(composer);
      }
      renderClaims(page.claims);
      coverage.replaceChildren();
      if (page.coverage?.length) {
        const sources = element('ul');
        for (const entry of page.coverage) {
          const label = sourceNames[entry.source];
          if (!label) continue;
          if (entry.scope === 'unknown') {
            const reason = entry.reason === 'not-configured' ? 'Source not configured'
              : entry.reason === 'source-unavailable' ? 'Source unavailable' : 'Coverage unknown';
            sources.append(element('li', label + ' · ' + reason + (entry.limited ? ' · More linked originals can be checked' : '')));
            continue;
          }
          const range = entry.from && entry.through ? (entry.from === entry.through ? ' · ' + entry.from : ' · ' + entry.from + ' to ' + entry.through) : '';
          const retained = entry.retainedSearch;
          const retainedRange = retained ? ' · Retained search ' + retained.from
            + (retained.from === retained.through ? '' : ' to ' + retained.through) + ' (UTC)' : '';
          const count = entry.visibleCount + (entry.visibleCount === 1 ? ' accessible link' : ' accessible links');
          sources.append(element('li', label + ' · ' + (entry.visibleCount ? count + range : 'No accessible links') +
            (entry.limited ? filter?.source ? ' · More linked originals can be checked'
              : ' · Choose this source to browse more' : '') +
            (entry.partialOriginals ? ' · Some originals are unavailable' : '') + retainedRange + (entry.partialProviderWindow ? ' · Only part of the provider search is retained' : '')));
        }
        coverage.append(element('h2', 'Source coverage'), sources, element('p', filter?.source
          ? 'Link counts and link dates describe the current source window.'
          : 'Link counts and link dates describe this view. Other history may exist.'));
      }
      work.replaceChildren();
      function renderWork(heading, items) {
        if (!items?.length) return;
        const list = element('ul');
        const labels = items.map(item => item.sourcePath && items.some(other => other !== item && other.title === item.title)
          ? item.title + ' · ' + item.sourcePath : item.title);
        for (const [index, item] of items.entries()) {
          const label = labels[index];
          const workLabel = labels.indexOf(label) !== labels.lastIndexOf(label) ? label + ' · ' + item.loopId.slice(-8) : label;
          const due = item.dueAt ?? item.dueDate;
          const native = item.workboard?.availability === 'available' ? ' · Workboard ' + item.workboard.status
            : item.workboard ? ' · Workboard status unavailable' : '';
          const row = element('li', workLabel + ' · ' + item.state + (due ? ' · ' + due : '') + native);
          row.style.overflowWrap = 'anywhere';
          const details = button('Open work');
          details.setAttribute('aria-label', 'Open work for ' + workLabel);
          details.addEventListener('click', () => void openWork(item), { signal: active });
          row.append(' ', details);
          list.append(row);
        }
        work.append(element('h2', heading), list);
      }
      renderWork('Current commitments', page.currentCommitments);
      if (page.commitmentsLimited) work.append(element('p', 'More linked sources or commitments may exist beyond this view.'));
      renderWork('Related work', page.relatedWork);
      cursor = page.cursor;
      status.textContent = page.historyTruncated ? 'Showing the first 48 email and quote entries. Choose the email source to browse more.'
        : entityListTruncated ? 'The Entity chooser shows the first 100 confirmed Entities.'
          : list.childElementCount ? '' : cursor ? 'No accessible originals in this window. Load more to continue.'
            : filter ? 'No history matches these filters.' : 'No authorized history is available.';
    } catch {
      if (!current(generation)) return;
      list.replaceChildren();
      identityDetails.replaceChildren();
      claims.replaceChildren();
      work.replaceChildren();
      coverage.replaceChildren();
      status.textContent = 'History is unavailable. Refresh to try again.';
    } finally {
      if (current(generation)) {
        loading = false;
        more.hidden = cursor === null;
        more.disabled = cursor === null;
        if (append && cursor === null) refresh.focus();
      }
    }
  }

  filters.addEventListener('submit', event => {
    event.preventDefault();
    if (since.value && until.value && since.value > until.value) {
      status.textContent = 'The start date must be on or before the end date.';
      return;
    }
    filter = { ...(!source.disabled && source.value ? { source: source.value } : {}),
      ...(kind.value ? { kind: kind.value } : {}), ...(since.value ? { since: since.value } : {}),
      ...(until.value ? { until: until.value } : {}) };
    if (!Object.keys(filter).length) filter = undefined;
    void load();
  }, { signal: active });
  chooser.addEventListener('change', () => void load(), { signal: active });
  refresh.addEventListener('click', () => refreshCatalog ? refreshCatalog(selected()?.entityId) : void load(), { signal: active });
  more.addEventListener('click', () => void load(true), { signal: active });
  active.addEventListener('abort', () => { clearOriginal(); container.replaceChildren(); }, { once: true });
  void load();
  if ((confirmation?.notice || focusChooser) && entities.length) chooser.focus();
  return () => lifetime.abort();
}

export function mountNativeEntityHistory(container, context) {
  const host = context.host;
  const lifetime = new AbortController();
  const signal = AbortSignal.any([lifetime.signal, context.signal, host.signal]);
  const document = container.ownerDocument;
  let presented = context.presented;
  let generation = 0;
  let unmount;
  let confirmationNotice;
  let query = '';
  let searchCursor;
  let nextSearch;
  const readable = () => !signal.aborted && presented && host.connection.connected && host.connection.canRead;
  const writable = () => readable() && host.connection.canWrite === true;
  const search = document.createElement('form');
  search.setAttribute('aria-label', 'Find a person or company');
  Object.assign(search.style, { display: 'flex', flexWrap: 'wrap', alignItems: 'end', gap: '0.5rem' });
  const searchLabel = document.createElement('label');
  searchLabel.textContent = 'Name';
  const searchInput = document.createElement('input');
  searchInput.type = 'search';
  searchInput.maxLength = 160;
  searchLabel.append(' ', searchInput);
  const searchButton = document.createElement('button');
  searchButton.type = 'submit';
  searchButton.textContent = 'Find Entity';
  const clearSearch = document.createElement('button');
  clearSearch.type = 'button';
  clearSearch.textContent = 'Clear search';
  const moreSearch = document.createElement('button');
  moreSearch.type = 'button';
  moreSearch.textContent = 'More search results';
  moreSearch.hidden = true;
  search.append(searchLabel, searchButton, moreSearch, clearSearch);
  searchInput.addEventListener('input', () => { moreSearch.disabled = searchInput.value.trim() !== query; }, { signal });
  moreSearch.addEventListener('click', () => {
    if (!nextSearch || searchInput.value.trim() !== query) return;
    searchCursor = nextSearch;
    void render(undefined, true);
  }, { signal });
  search.addEventListener('submit', event => {
    event.preventDefault();
    query = searchInput.value.trim();
    searchCursor = undefined;
    void render(undefined, true);
  }, { signal });
  clearSearch.addEventListener('click', () => {
    query = '';
    searchCursor = undefined;
    searchInput.value = '';
    void render(undefined, true);
  }, { signal });
  async function render(initialEntityId, fromSearch = false) {
    const onPage = ++generation;
    unmount?.();
    unmount = undefined;
    container.replaceChildren();
    if (!readable()) return;
    const status = document.createElement('p');
    status.setAttribute('role', 'status');
    status.tabIndex = -1;
    status.textContent = 'Loading Entity history…';
    container.append(status);
    clearSearch.hidden = !query;
    nextSearch = undefined;
    moreSearch.hidden = true;
    if (query || fromSearch) container.append(search);
    const current = () => readable() && onPage === generation;
    try {
      const response = await host.request('command-center.v1.entity-history.list', { schemaVersion: 1, ...(query ? { query } : {}),
        ...(searchCursor ? { searchCursor } : {}) });
      if (!current()) return;
      const result = response?.result ?? response;
      nextSearch = result?.nextSearch;
      moreSearch.hidden = !nextSearch;
      moreSearch.disabled = searchInput.value.trim() !== query;
      if (!result?.configured && !writable()) {
        status.textContent = 'Entity history has no approved sources.';
        return;
      }
      const restoreFocus = status.getRootNode().activeElement === status;
      unmount = mountEntityHistory(container, {
        entities: result?.entities ?? [], initialEntityId, entityListTruncated: result?.entityListTruncated, signal,
        catalogSearch: query || result?.entityListTruncated ? search : undefined, catalogQuery: query,
        pagedSearch: Boolean(searchCursor || nextSearch),
        focusChooser: fromSearch && Boolean(query), refreshCatalog: entityId => void render(entityId),
        ...(host.navigation?.openPage ? { openWorkboard: value => host.navigation.openPage(nativeWorkboardCardTarget(value)) } : {}),
        ...(writable() ? { confirmation: {
          canWrite: () => current() && writable(),
          notice: confirmationNotice,
          async request(method, input) {
            if (!current() || !writable()) throw new Error('Entity confirmation is unavailable.');
            const response = await host.request(method, { schemaVersion: 1, ...input });
            if (!current() || !writable()) throw new Error('Entity confirmation is unavailable.');
            return response?.result ?? response;
          },
          async lookup(query) {
            const response = await host.request('command-center.v1.entity-identity.lookup', { schemaVersion: 1, query });
            return response?.result ?? response;
          },
          async confirm(input) {
            if (!current() || !writable()) throw new Error('Entity confirmation is unavailable.');
            const response = await host.request('command-center.v1.entity-identity.confirm', input);
            const result = response?.result ?? response;
            const exact = input.action === 'establish' ? result?.entityId : result?.affiliationId
              && (!input.affiliationId || result.affiliationId === input.affiliationId)
              && result.affiliationRevision === (input.expectedRevision ?? 0) + 1;
            if (!exact) {
              throw new Error('An Entity confirmation receipt is unavailable.');
            }
          },
          onConfirmed(message, entityId) { confirmationNotice = message; void render(entityId); }
        }, reviewComposer: {
          canWrite: () => current() && writable(),
          async request(method, params) {
            if (!current() || !writable()) throw new Error('Entity review is unavailable.');
            const response = await host.request(method, params);
            if (!current() || !writable()) throw new Error('Entity review is unavailable.');
            return response?.result ?? response;
          },
          ...(host.navigation?.openPage ? { openReview({ requestId, kind }) {
            host.navigation.openPage({ id: 'attention', params: { entityReview: requestId, entityReviewKind: kind } });
          } } : {})
        } } : {}),
        ...(writable() ? { async confirmQuoteCopy(intent) {
          if (!current() || !writable()) throw new Error('Copy confirmation is unavailable.');
          const response = await host.request('command-center.v1.entity-identity.confirm', intent);
          const receipt = response?.result ?? response;
          if (!current() || receipt?.groupingId !== intent.logicalOperationId || receipt?.decision !== intent.decision) {
            throw new Error('Copy confirmation receipt is unavailable.');
          }
        } } : {}),
        readEmail: async input => {
          if (!current()) throw new Error('Entity history is unavailable.');
          const response = await host.request('command-center.v1.entity-history.email.read', { schemaVersion: 1, ...input });
          if (!current()) throw new Error('Entity history is unavailable.');
          return response?.result ?? response;
        },
        openImportedMessage(params) {
          if (current()) host.navigation.openPage({ id: 'histories', params });
        },
        readMessenger: async input => {
          if (!current()) throw new Error('Entity history is unavailable.');
          const response = await host.request('command-center.v1.entity-history.messenger.read', { schemaVersion: 1, ...input });
          if (!current()) throw new Error('Entity history is unavailable.');
          return response?.result ?? response;
        },
        ...(result?.smsConfigured && writable() ? { reviewSms: {
          async request(method, input) {
            if (!current() || !writable()) throw new Error('SMS contact review is unavailable.');
            const response = await host.request(method, { schemaVersion: 1, ...input });
            if (!current() || !writable()) throw new Error('SMS contact review is unavailable.');
            return response?.result ?? response;
          },
          async list(offset, snapshotRevision, entityId) {
            if (!current() || !writable()) throw new Error('SMS review is unavailable.');
            const response = await host.request('command-center.v1.entity-history.sms.list', {
              schemaVersion: 1, offset, ...(entityId === undefined ? {} : { entityId }), ...(snapshotRevision === undefined ? {} : { snapshotRevision })
            });
            return response?.result ?? response;
          },
          async confirm(intent) {
            if (!current() || !writable()) throw new Error('SMS review is unavailable.');
            const response = await host.request('command-center.v1.entity-identity.confirm', intent);
            const receipt = response?.result ?? response;
            if (receipt?.entityId !== intent.entityId || !Number.isSafeInteger(receipt.associationRevision)) {
              throw new Error('Confirmation receipt unavailable.');
            }
          }
        } } : {}),
        readSms: async input => {
          if (!current()) throw new Error('Entity history is unavailable.');
          const response = await host.request('command-center.v1.entity-history.sms.read', { schemaVersion: 1, ...input });
          if (!current()) throw new Error('Entity history is unavailable.');
          return response?.result ?? response;
        },
        readFiledDocument: async input => {
          if (!current()) throw new Error('Entity history is unavailable.');
          const response = await host.request('command-center.v1.entity-history.document.read', { schemaVersion: 1, ...input });
          if (!current()) throw new Error('Entity history is unavailable.');
          return response?.result ?? response;
        },
        readDocument: descriptor => readNativeDocument({
          signal,
          request: (method, params) => {
            if (!current()) throw new Error('Entity history is unavailable.');
            return host.request(method, params);
          }
        }, descriptor),
        read: async input => {
          if (!current()) throw new Error('Entity history is unavailable.');
          const response = await host.request('command-center.v1.entity-history.read', { schemaVersion: 1, ...input });
          if (!current()) throw new Error('Entity history is unavailable.');
          return response?.result ?? response;
        }
      });
      if (restoreFocus) focusPage();
      if (fromSearch && (!query || !result?.entities?.length) && (query || result?.entityListTruncated)) {
        (nextSearch && !moreSearch.disabled ? moreSearch : searchInput).focus();
      }
    } catch {
      if (current()) {
        status.textContent = query ? 'Entity search is unavailable. Start the search again or clear it.' : 'Entity history is unavailable.';
        if (fromSearch) searchInput.focus();
      }
    }
  }
  function focusPage() {
    const target = container.firstElementChild;
    if (!target || !readable()) return;
    target.tabIndex = -1;
    target.focus();
  }
  let connected = readable();
  let canConfirm = writable();
  const unsubscribe = host.subscribe(() => {
    const next = readable();
    const nextCanConfirm = writable();
    if (connected !== next || canConfirm !== nextCanConfirm) {
      connected = next;
      canConfirm = nextCanConfirm;
      confirmationNotice = undefined;
      if (!next) {
        query = '';
        searchCursor = undefined;
        searchInput.value = '';
      }
      void render();
    }
  });
  void render();
  return {
    focus: focusPage,
    update(next) {
      if (presented === next.presented) return;
      presented = next.presented;
      connected = readable();
      canConfirm = writable();
      confirmationNotice = undefined;
      void render();
    },
    dispose() {
      lifetime.abort();
      unsubscribe();
      unmount?.();
      container.replaceChildren();
    }
  };
}
