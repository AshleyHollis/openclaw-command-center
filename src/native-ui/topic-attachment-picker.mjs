import { createTopicKnowledgeReader, parseKnowledgeSelection, readVerifiedKnowledgeText, requireSelectionScope, sameKnowledgeScope } from './topic-knowledge.mjs';

/** Select one versioned attachment in the current Knowledge store. */
export function mountTopicAttachmentPicker(doc, {
  host, signal, kind, recordLabel = 'Knowledge record ID or link', extension = '.json', loadLabel,
  maxBytes, clearOnSelectionChange = false, initialSelection, onLoad, onClear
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

  function showFiles(candidates) {
    files = candidates;
    attachments.replaceChildren(...files.map((file, index) => {
      const option = doc.createElement('option');
      option.textContent = file.name;
      option.value = String(index);
      return option;
    }));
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

  async function load(locator, current, restored = false) {
    const before = await reader.scope();
    if (!current()) return;
    ensureScope(scope, before);
    const text = await readVerifiedKnowledgeText({ locator, readAttachment: reader.attachment, signal, maxBytes });
    const after = await reader.scope();
    if (!current()) return;
    ensureScope(before, after);
    onLoad({ text, locator, scope: after, restored });
    status.textContent = `Loaded ${locator.name}.`;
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
      const candidates = await reader.attachments(selection.id, extension);
      if (!current()) return;
      showFiles(candidates);
      status.textContent = files.length ? `Select a verified ${kind} attachment.` : 'This record has no verified ' + extension.slice(1).toUpperCase() + ' attachment.';
    });
  });
  const read = button(loadLabel ?? `Load ${kind} options`, () => void run(current => {
    if (clearOnSelectionChange) onClear();
    return load(files[Number(attachments.value)], current);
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
  if (initialSelection) {
    const { id, path, sha256 } = initialSelection.locator;
    record.value = id;
    void run(async current => {
      const before = await reader.scope();
      if (!current()) return;
      ensureScope(initialSelection.scope, before);
      const candidates = await reader.attachments(id, extension);
      if (!current()) return;
      const index = candidates.findIndex(file => file.path === path && file.sha256 === sha256);
      if (index < 0) throw new Error('The research attachment changed. Find and review the current options.');
      scope = before;
      showFiles(candidates);
      attachments.selectedIndex = index;
      await load(candidates[index], current, true);
    });
  }
  return root;
}
