import { createEntitySourceSearch } from './entity-source-search.mjs';

const unwrap = response => response?.result ?? response;
const boundedInteger = (value, maximum) => Number.isSafeInteger(value) && value >= 0 && value <= maximum;

const messengerRevision = value => /^[a-f0-9]{64}$/u.test(value);
const directPosition = value => typeof value === 'string' && /^(0|[1-9][0-9]{0,15})$/u.test(value)
  && boundedInteger(Number(value), Number.MAX_SAFE_INTEGER) ? Number(value) : null;

/** Historical source view only. The host owns all active Chat composition. */
export function mountHistoryPage(container, context, { mountHistoryCatalog, mountHistoryMessages, mountHistoryChrome } = {}) {
  const host = context.host; const document = container.ownerDocument;
  const lifetime = new AbortController();
  const signal = AbortSignal.any([context.signal, host.signal, lifetime.signal]);
  let props = { ...context.props }; let presented = context.presented; let generation = 0;
  let disposePage;
  let position = directPosition(props.position);
  let offset = position ?? 0;
  let focusRequested = position !== null;
  let nextOffset = null; let selected; const previousOffsets = []; const urls = new Set();
  const element = (tag, text) => { const node = document.createElement(tag); if (text) node.textContent = text; return node; };
  const button = text => { const node = element('button', text); node.type = 'button'; return node; };
  const title = element('h1', 'Imported History');
  const notice = element('p', 'Read-only preserved history. Continue ongoing conversations in native Chat.');
  const status = element('p'); status.setAttribute('role', 'status'); status.tabIndex = -1;
  const all = button('All Imported Histories'); const refresh = button('Refresh History');
  const catalog = element('ul'); const messages = element('section'); messages.setAttribute('aria-label', 'Preserved messages');
  const previous = button('Previous Messages'); const next = button('Next Messages');
  const downloads = element('div');
  const disposeChrome = mountHistoryChrome?.(container, { title, notice, all, refresh, status, catalog, messages, previous, next, downloads });
  if (!mountHistoryChrome) container.replaceChildren(title, notice, all, refresh, status, catalog, messages, previous, next, downloads);
  const readable = () => !signal.aborted && presented && host.connection.connected && host.connection.canRead;
  const current = pending => readable() && pending === generation;
  const cleanDownloads = () => { for (const url of urls) URL.revokeObjectURL(url); urls.clear(); downloads.replaceChildren(); };
  const report = error => { status.textContent = host.redact(error?.message ?? 'Imported History is unavailable.'); };
  async function download(message, file) {
    if (!readable() || !selected) return;
    const pending = generation; const historyId = selected; const chunks = []; let byteOffset = 0;
    status.textContent = `Reading ${file.filename}…`;
    try {
      if (!boundedInteger(file.totalBytes, 67_108_864) || !/^[a-f0-9]{64}$/.test(file.revision)) throw new Error('Attachment identity is unavailable.');
      do {
        const result = unwrap(await host.request('command-center.v1.histories.attachment-read', { schemaVersion: 1, historyId,
          messageId: message.messageId, attachmentId: file.attachmentId, offset: byteOffset, observedRevision: file.revision }));
        if (!current(pending) || selected !== historyId) return;
        if (result?.historyId !== historyId || result.messageId !== message.messageId || result.attachmentId !== file.attachmentId || result.revision !== file.revision ||
            result.totalBytes !== file.totalBytes || result.declaredBytes !== file.declaredBytes || result.preservationStatus !== file.preservationStatus ||
            result.byteOffset !== byteOffset || typeof result.contentBase64 !== 'string' || result.contentBase64.length > 349_528) throw new Error('The exact attachment changed during retrieval.');
        const bytes = Uint8Array.from(atob(result.contentBase64), character => character.charCodeAt(0));
        if (result.nextOffset !== byteOffset + bytes.length || result.nextOffset > file.totalBytes || result.complete !== (result.nextOffset === file.totalBytes) || (!result.complete && !bytes.length)) throw new Error('The attachment response is incomplete.');
        chunks.push(bytes); byteOffset = result.nextOffset;
      } while (byteOffset < file.totalBytes);
      const blob = new Blob(chunks, { type: 'application/octet-stream' });
      const digest = [...new Uint8Array(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer()))].map(byte => byte.toString(16).padStart(2, '0')).join('');
      if (!current(pending) || selected !== historyId) return;
      if (digest !== file.revision) throw new Error('Attachment verification failed; no download was offered.');
      const url = URL.createObjectURL(blob); urls.add(url);
      const link = element('a', `Save ${file.filename}`); link.href = url;
      link.download = file.filename.replace(/[\\/\x00-\x1f]/g, '_') || 'attachment';
      downloads.append(link); link.click(); status.textContent = `Verified preserved export bytes for ${file.filename}. Download started.`;
    } catch (error) { if (current(pending)) report(error); }
  }
  function messengerSenderControl(entry, page) {
    const { message, details } = entry;
    const action = button('Link Messenger sender');
    const content = element('div');
    const panel = element('div');
    panel.append(action, content);
    const pending = generation;
    const available = () => current(pending) && selected === props.historyId && host.connection.canWrite === true;
    action.addEventListener('click', async () => {
      if (!available()) return;
      action.disabled = true;
      const feedback = element('p', 'Loading confirmed Entities…');
      feedback.setAttribute('role', 'status');
      content.replaceChildren(feedback);
      try {
        const list = unwrap(await host.request('command-center.v1.entity-history.list', { schemaVersion: 1 }));
        if (!available()) return;
        const entities = list.entities.filter(item => item.entityId && item.entityRevision);
        if (!entities.length && !list.entityListTruncated) { feedback.textContent = 'Confirm a sender Entity in Entity history first.'; return; }
        const field = element('select');
        const prompt = element('option', 'Choose an Entity');
        prompt.value = '';
        field.append(prompt);
        for (const item of entities) {
          const description = entities.some(other => other !== item && other.label === item.label)
            ? item.label + ' · ' + item.kind + ' · ' + item.entityId.slice(-8) : item.label;
          const choice = element('option', description);
          choice.value = item.entityId;
          field.append(choice);
        }
        const label = element('label', 'Sender Entity ');
        label.append(field);
        const confirm = button('Confirm Messenger sender');
        confirm.disabled = true;
        const expectedRevision = details.senderAssociationRevision;
        const explain = expectedRevision === null ? 'This links only the selected message.'
          : 'This changes the existing sender link for the selected message.';
        feedback.textContent = explain;
        const additional = element('fieldset');
        const choices = expectedRevision === null ? page.filter(item => item !== entry && item.message.author === message.author
          && item.details.senderAssociationRevision === null && messengerRevision(item.details.messageRevision)) : [];
        const selections = choices.map(item => {
          const input = element('input');
          input.type = 'checkbox';
          const excerpt = item.message.text.trim().slice(0, 140) || 'No message text';
          const caption = element('label');
          caption.append(input, ' ' + item.message.timestamp + ' · ' + excerpt);
          const row = element('div');
          row.append(caption);
          return { input, item, row };
        });
        if (selections.length) {
          additional.append(element('legend', 'Also link these messages'), ...selections.map(({ row }) => row));
          additional.addEventListener('change', () => {
            if (!intent) {
              const count = 1 + selections.filter(({ input }) => input.checked).length;
              confirm.textContent = count === 1 ? 'Confirm Messenger sender' : 'Confirm sender for ' + count + ' messages';
              feedback.textContent = count === 1 ? explain : 'Only the main message and the checked messages will be linked.';
            }
          }, { signal });
        }
        let intent;
        let saving = false;
        const senderSearch = createEntitySourceSearch({ document, signal, select: field, entities,
          truncated: list.entityListTruncated, current: () => available() && !intent, label: 'Find confirmed Messenger sender',
          request: async (method, params) => unwrap(await host.request(method, { schemaVersion: 1, ...params })) });
        field.addEventListener('change', () => { if (!intent) confirm.disabled = !field.value; }, { signal });
        confirm.addEventListener('click', async () => {
          const entity = senderSearch.find();
          if (!available() || !entity || saving) return;
          if (!intent) {
            const messages = [entry, ...selections.filter(({ input }) => input.checked).map(({ item }) => item)]
              .map(item => ({ messageId: item.message.messageId, messageRevision: item.details.messageRevision }));
            intent = { schemaVersion: 1, logicalOperationId: crypto.randomUUID(), entityId: entity.entityId,
              entityRevision: entity.entityRevision, historyId: selected,
              ...(messages.length > 1 ? { action: 'messenger-senders', messages }
                : { action: 'messenger-sender', ...messages[0], expectedRevision }) };
          }
          saving = true;
          field.disabled = confirm.disabled = additional.disabled = true;
          feedback.textContent = 'Recording sender link…';
          try {
            const receipt = unwrap(await host.request('command-center.v1.entity-identity.confirm', intent));
            if (!available()) return;
            if (intent.action === 'messenger-senders') {
              const links = Array.isArray(receipt?.linked) ? new Map(receipt.linked.map(item => [item.messageId, item.associationRevision])) : new Map();
              if (receipt?.entityId !== intent.entityId || receipt.historyId !== intent.historyId || links.size !== intent.messages.length
                || intent.messages.some(item => links.get(item.messageId) !== 1)) throw new Error('Confirmation outcome unknown.');
              for (const item of page) if (links.has(item.message.messageId)) item.details.senderAssociationRevision = links.get(item.message.messageId);
              feedback.textContent = 'Messenger sender confirmed for ' + links.size + ' messages.';
            } else {
              if (!Number.isSafeInteger(receipt?.associationRevision)) throw new Error('Confirmation outcome unknown.');
              details.senderAssociationRevision = receipt.associationRevision;
              feedback.textContent = 'Messenger sender confirmed.';
            }
            action.disabled = false;
          } catch (error) {
            if (!available()) return;
            if (['conflict', 'not-found', 'invalid-request'].includes(error?.code)) feedback.textContent = 'Refresh the history and review the current message.';
            else {
              feedback.textContent = 'The confirmation outcome is unknown.';
              confirm.textContent = 'Retry the same confirmation';
              confirm.disabled = false;
            }
          } finally { saving = false; }
        }, { signal });
        content.prepend(...(senderSearch.panel ? [senderSearch.panel] : []), label, ...(selections.length ? [additional] : []), confirm);
        field.focus();
      } catch {
        if (available()) { feedback.textContent = 'Confirmed Entities are unavailable.'; action.disabled = false; }
      }
    }, { signal });
    return panel;
  }
  function projectMessage(entry, page) {
    // Imported embeds and provenance stay text. Active source retrieval
    // remains with the existing, verified attachment reader.
    const { message, details } = entry;
    return {
      author: message.author + (message.bot ? ' · bot' : ''),
      timestamp: message.timestamp,
      text: message.text,
      details: message.detailsJson,
      embedText: (details.message?.embeds ?? []).flatMap(embed => [embed.title, embed.description].filter(text => typeof text === 'string')),
      unavailableCount: details.unavailableAttachments?.length ?? 0,
      attachments: message.attachments.map(file => ({ file,
        caption: file.preservationStatus === 'declared-representation-unverified'
          ? 'Preserved export copy: ' + file.totalBytes + ' bytes; source declared ' + file.declaredBytes + ' bytes. The declared original representation is unverified.'
          : file.preservationStatus === 'export-copy-pending-verification'
            ? 'Attachment bytes are verified when downloaded.'
            : undefined
      })),
      original: message,
      senderControl: host.connection.canWrite === true && messengerRevision(details.messageRevision)
        && (details.senderAssociationRevision === null || Number.isSafeInteger(details.senderAssociationRevision))
        ? messengerSenderControl(entry, page) : undefined
    };
  }

  function renderMessage(message, read) {
    const article = element('article'); article.style.overflowWrap = 'anywhere'; article.setAttribute('dir', 'auto');
    article.append(element('h2', message.author));
    const time = element('time', message.timestamp); time.dateTime = message.timestamp; article.append(time);
    const text = element('pre', message.text); text.style.whiteSpace = 'pre-wrap'; text.style.fontFamily = 'inherit'; article.append(text);
    if (message.senderControl) article.append(message.senderControl);
    for (const embed of message.embedText) article.append(element('p', embed));
    if (message.unavailableCount) article.append(element('p', unavailableAttachmentText(message.unavailableCount)));
    for (const { file, caption } of message.attachments) {
      if (caption) article.append(element('p', caption));
      const control = button('Download ' + file.filename);
      control.addEventListener('click', () => read(message.original, file), { signal }); article.append(control);
    }
    const details = element('details'); details.append(element('summary', 'Original message and provenance'));
    const raw = element('pre', message.details); raw.style.whiteSpace = 'pre-wrap'; details.append(raw); article.append(details);
    return article;
  }
  async function load(pagingControl) {
    const activeElement = () => pagingControl?.getRootNode().activeElement;
    const restorePagingFocus = pagingControl && activeElement() === pagingControl;
    const pending = ++generation;
    disposePage?.(); disposePage = undefined;
    cleanDownloads(); catalog.replaceChildren(); messages.replaceChildren(); selected = undefined;
    previous.disabled = true; next.disabled = true; title.textContent = 'Imported History';
    if (!readable()) { status.textContent = 'Connect with read access to view preserved history.'; return; }
    status.textContent = 'Loading preserved history…';
    try {
      if (!props.historyId) {
        const result = unwrap(await host.request('command-center.v1.histories.list', { schemaVersion: 1, ...(props.topicId ? { topicId: props.topicId } : {}) }));
        if (!current(pending)) return;
        if (!Array.isArray(result?.histories)) throw new Error('The preserved history catalog is unavailable.');
        if (result.histories.some(history => history.readOnly !== true || (props.topicId && history.topicId !== props.topicId))) throw new Error('The exact history association is unavailable.');
        const open = historyId => { if (current(pending)) host.navigation.openPage({ id: 'histories', params: { historyId } }); };
        const titles = new Map();
        for (const { title } of result.histories) titles.set(title, (titles.get(title) ?? 0) + 1);
        const histories = result.histories.map(row => titles.get(row.title) > 1
          ? { ...row, title: row.title + ' · ' + row.historyId.slice(-8) } : row);
        if (mountHistoryCatalog) disposePage = mountHistoryCatalog(catalog, histories, open);
        else {
          const fragment = document.createDocumentFragment();
          for (const history of histories) {
            const row = element('li'); const read = button('Read ' + history.title);
            read.addEventListener('click', () => open(history.historyId), { signal });
            row.append(read, document.createTextNode(' · ' + history.totalMessages + ' messages')); fragment.append(row);
          }
          catalog.replaceChildren(fragment);
        }
        status.textContent = result.histories.length + ' preserved histories.'; return;
      }
      // Keep each live history page comfortably below the Gateway's interactive
      // transport budget.  Preserved histories are deliberately paginated;
      // asking for fifty full provenance records at once can block the browser
      // connection before the read-only view has a chance to render.
      const result = unwrap(await host.request('command-center.v1.histories.read', { schemaVersion: 1, historyId: props.historyId, offset, limit: 10 }));
      if (!current(pending)) return;
      if (result?.historyId !== props.historyId || result.readOnly !== true || !Array.isArray(result.messages) || result.offset !== offset ||
          !boundedInteger(result.totalMessages, Number.MAX_SAFE_INTEGER) || typeof result.hasMore !== 'boolean' ||
          (result.hasMore ? !boundedInteger(result.nextOffset, result.totalMessages) || result.nextOffset <= offset || result.nextOffset !== offset + result.messages.length : result.nextOffset !== null || offset + result.messages.length !== result.totalMessages)) throw new Error('The preserved message page is incomplete.');
      const exactPage = position !== null && offset === position;
      if (exactPage && result.messages[0]?.messageId !== props.messageId) throw new Error('The exact preserved message is unavailable.');
      const entries = result.messages.map(message => ({ message, details: JSON.parse(message.detailsJson) }));
      selected = result.historyId;
      const page = entries.map(entry => projectMessage(entry, entries));
      const read = (message, file) => { if (current(pending)) void download(message, file); };
      if (mountHistoryMessages) disposePage = mountHistoryMessages(messages, page, read);
      else messages.replaceChildren(...page.map(message => renderMessage(message, read)));
      if (exactPage && focusRequested && messages.firstElementChild) {
        focusRequested = false;
        messages.firstElementChild.tabIndex = -1;
        messages.firstElementChild.focus();
      }
      title.textContent = result.title;
      nextOffset = result.nextOffset; previous.disabled = previousOffsets.length === 0; next.disabled = !result.hasMore;
      status.textContent = result.messages.length ? `Messages ${offset + 1}–${offset + result.messages.length} of ${result.totalMessages}.` : 'No messages in this preserved history.';
    } catch (error) { if (current(pending)) { messages.replaceChildren(); report(error); } }
    finally {
      const active = activeElement();
      if (restorePagingFocus && current(pending) && (!active || active === document.body || active === pagingControl)) {
        const alternate = pagingControl === next ? previous : next;
        const target = !pagingControl.disabled ? pagingControl : !alternate.disabled ? alternate : status;
        target.focus({ preventScroll: true });
      }
    }
  }
  all.addEventListener('click', () => { if (readable()) host.navigation.openPage({ id: 'histories' }); }, { signal });
  refresh.addEventListener('click', () => void load(), { signal });
  previous.addEventListener('click', () => {
    if (!readable() || previous.disabled || !previousOffsets.length) return;
    offset = previousOffsets.pop(); void load(previous);
  }, { signal });
  next.addEventListener('click', () => {
    if (!readable() || next.disabled || nextOffset === null) return;
    previousOffsets.push(offset); offset = nextOffset; void load(next);
  }, { signal });
  let connectionReadable = readable(); let connection = host.connection;
  const unsubscribe = host.subscribe(() => {
    const next = readable();
    if (next !== connectionReadable || connection !== host.connection) {
      connectionReadable = next; connection = host.connection; void load();
    }
  });
  void load();
  return {
    update(next) {
      if (props.historyId === next.props.historyId && props.topicId === next.props.topicId && props.position === next.props.position && props.messageId === next.props.messageId && presented === next.presented) return;
      props = { ...next.props }; presented = next.presented; position = directPosition(props.position); focusRequested = position !== null; offset = position ?? 0; previousOffsets.length = 0; void load();
    },
    focus() { all.focus(); },
    dispose() { generation++; lifetime.abort(); unsubscribe(); disposePage?.(); cleanDownloads(); disposeChrome?.(); container.replaceChildren(); }
  };
}

export function unavailableAttachmentText(count) {
  return count === 1 ? 'One attachment is unavailable in this export.'
    : count + ' attachments are unavailable in this export.';
}
