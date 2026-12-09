import { createTopicKnowledgeReader, parseKnowledgeSelection, readVerifiedKnowledgeText, requireSelectionScope, sameKnowledgeScope } from './topic-knowledge.mjs';

/** Select one versioned attachment in the current Knowledge store. */
export function mountTopicAttachmentPicker(doc, {
  host, signal, kind, recordLabel = 'Knowledge record ID or link', maxBytes, clearOnSelectionChange = false, onLoad, onClear
}) {
  const reader = createTopicKnowledgeReader(host, signal);
  const pageUrl = doc.defaultView.location.href;
  const root = doc.createElement('div');
  const record = doc.createElement('input');
  const attachments = doc.createElement('select');
  const status = doc.createElement('p');
  status.setAttribute('role', 'status');
  const field = (text, input) => {
    const label = doc.createElement('label');
    label.textContent = text;
    input.setAttribute('aria-label', text);
    label.append(input);
    return label;
  };
  const button = (text, run) => {
    const control = doc.createElement('button');
    control.type = 'button';
    control.textContent = text;
    control.addEventListener('click', run, { signal });
    return control;
  };
  let generation = 0;
  let scope;
  let files = [];

  function resetFiles() {
    files = [];
    attachments.replaceChildren();
    read.disabled = true;
  }

  function ensureScope(before, after) {
    if (sameKnowledgeScope(before, after)) return;
    resetFiles();
    onClear();
    throw new Error('The Knowledge store changed. Select the source again.');
  }

  async function run(action) {
    const request = ++generation;
    const current = () => request === generation && !signal.aborted;
    find.disabled = read.disabled = true;
    status.textContent = '';
    try { await action(current); }
    catch (error) { if (current()) status.textContent = host.redact(error.message); }
    finally {
      if (!signal.aborted) {
        find.disabled = false;
        read.disabled = !files.length;
      }
    }
  }

  const find = button(`Find ${kind} attachments`, () => {
    if (clearOnSelectionChange) onClear();
    resetFiles();
    void run(async current => {
      const selection = parseKnowledgeSelection(record.value, pageUrl);
      const actual = await reader.scope();
      if (!current()) return;
      if (scope && !sameKnowledgeScope(scope, actual)) onClear();
      scope = actual;
      requireSelectionScope(selection, actual);
      const candidates = await reader.attachments(selection.id, '.json');
      if (!current()) return;
      files = candidates;
      attachments.replaceChildren(...files.map((file, index) => {
        const option = doc.createElement('option');
        option.textContent = file.name;
        option.value = String(index);
        return option;
      }));
      status.textContent = files.length ? `Select a verified ${kind} attachment.` : 'This record has no verified JSON attachment.';
    });
  });
  const read = button(`Load ${kind} options`, () => void run(async current => {
    if (clearOnSelectionChange) onClear();
    const locator = files[Number(attachments.value)];
    const before = await reader.scope();
    if (!current()) return;
    ensureScope(scope, before);
    const text = await readVerifiedKnowledgeText({ locator, readAttachment: reader.attachment, signal, maxBytes });
    const after = await reader.scope();
    if (!current()) return;
    ensureScope(before, after);
    onLoad({ text, locator, scope: after });
    status.textContent = `Loaded ${locator.name}.`;
  }));
  read.disabled = true;
  function selectionChanged() {
    generation += 1;
    if (clearOnSelectionChange) onClear();
  }
  record.addEventListener('input', () => { selectionChanged(); resetFiles(); }, { signal });
  attachments.addEventListener('change', selectionChanged, { signal });
  const unsubscribe = host.subscribe(() => {
    if (host.connection.connected && host.connection.canRead) return;
    generation += 1;
    resetFiles();
    onClear();
    status.textContent = 'Connect with read access to open the selected Knowledge source.';
  });
  signal.addEventListener('abort', unsubscribe, { once: true });
  root.append(field(recordLabel, record), find, field(`Verified ${kind} attachment`, attachments), read, status);
  return root;
}
