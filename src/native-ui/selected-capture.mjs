import { channels, containsCredential, validateSelection, validateSourceLink } from './shared-selection.mjs';
import { resolveBillActionLocalTime } from './bill-action-time.mjs';

const normalizedText = text => text.trim().normalize('NFC').replaceAll('\r\n', '\n');

async function fingerprint(text, reference) {
  const normalized = normalizedText(text);
  const encoder = new TextEncoder();
  // 0xff is never valid UTF-8. Referenced messages cannot match raw pasted JSON.
  const payload = encoder.encode(reference ? JSON.stringify([reference, normalized]) : normalized);
  const bytes = reference ? new Uint8Array(payload.length + 1) : payload;
  if (reference) { bytes[0] = 0xff; bytes.set(payload, 1); }
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), byte => byte.toString(16).padStart(2, '0')).join('');
}

export function renderSelectedCapture(parent, { element, host, unwrap, dashboard, load, active }) {
  const panel = element('details');
  panel.append(element('summary', 'Capture a selected message or file'));
  const form = element('form');
  const fields = element('fieldset');
  const status = element('p'); status.setAttribute('role', 'status');
  const field = (name, type = 'input') => {
    const label = element('label', name + ' ');
    const control = element(type);
    label.append(control); fields.append(label); label.style.display = 'block';
    control.style.maxWidth = '100%';
    return control;
  };
  const select = (name, values) => {
    const control = field(name, 'select');
    for (const [value, label] of [['', 'Choose…'], ...values]) {
      const option = element('option', label); option.value = value; control.append(option);
    }
    return control;
  };
  const route = select('Send to', [['task', 'Attention (response needed)'], ['plan', 'Planner'], ['note', 'Topic Note draft (local only)'], ['ignore', 'Ignore FYI']]);
  const topic = select('Destination Topic', (dashboard.topics ?? []).map(item => [item.topicId, item.name ?? item.topicId]));
  const channel = select('Message source', channels.map(key => [key, key.toUpperCase()]));
  const link = field('Original HTTPS link (optional)');
  const reference = field('Item reference (optional, without a link)');
  reference.maxLength = 100; reference.autocomplete = 'off';
  const syncReference = () => {
    reference.disabled = Boolean(link.value.trim()) || !['task', 'plan'].includes(route.value);
    reference.parentElement.style.display = reference.disabled ? 'none' : 'block';
    if (reference.disabled) reference.value = '';
  };
  link.oninput = syncReference; syncReference();
  fields.append(element('p', 'Paste text or drop one text file or screenshot here. Images stay on this device. Transcribe the relevant part. Leave out verification codes and passwords.'));
  const file = field('Local preview'); file.type = 'file'; file.accept = '.txt,.md,image/png,image/jpeg,image/webp';
  const image = element('img'); image.alt = 'Selected screenshot'; image.hidden = true; image.style.maxWidth = '100%'; fields.append(image);
  const body = field('Selected text', 'textarea'); body.rows = 4;
  fields.append(element('p', 'Note drafts stay on this device until you leave. Tasks match identical text and the same original link in this Topic. Without a link, use distinct references for identical messages. Reuse the same reference on retry.'));
  const title = field('Short title'); title.maxLength = 300;
  const useTitle = element('button', 'Use first line as title'); useTitle.type = 'button'; fields.append(useTitle);
  const selectedMessage = () => ['task', 'plan'].includes(route.value) && ['sms', 'messenger'].includes(channel.value);
  const firstLine = () => {
    const text = normalizedText(body.value);
    if (!selectedMessage() || !text || text.length > 16000 || containsCredential(text)) return '';
    const line = text.split(/[\r\n]/u, 1)[0].trim();
    if (/\p{Cc}|\w+:\/\//u.test(line)) return '';
    return Array.from(line).slice(0, 100).join('').trim();
  };
  const showTitle = () => { useTitle.hidden = Boolean(title.value.trim()) || !firstLine(); };
  title.oninput = showTitle;
  useTitle.onclick = () => {
    title.value = firstLine();
    title.dispatchEvent(new Event('input', { bubbles: true }));
    title.focus();
  };
  const dueDate = field('Due date (optional)'); dueDate.type = 'date';
  const dueTime = field('Due time (optional, local time)'); dueTime.type = 'time';
  const when = field('Plan for (local time)'); when.type = 'datetime-local'; when.parentElement.hidden = true;
  const showTiming = () => {
    const available = selectedMessage();
    showTitle();
    dueDate.parentElement.hidden = dueTime.parentElement.hidden = !available;
    if (!available) dueDate.value = dueTime.value = '';
    when.parentElement.hidden = route.value !== 'plan';
  };
  route.onchange = () => { syncReference(); showTiming(); };
  channel.onchange = showTiming;
  showTiming();
  const save = element('button', 'Apply selection'); save.type = 'submit'; fields.append(save);
  const draft = element('textarea'); draft.readOnly = true; draft.hidden = true;
  draft.setAttribute('aria-label', 'Local Topic Note draft'); draft.rows = 8;
  form.oninput = () => { draft.hidden = true; draft.value = ''; status.textContent = ''; };
  form.append(fields, status, draft); panel.append(form); parent.append(panel);

  function clearSelectionMetadata() {
    form.oninput();
    title.value = link.value = reference.value = when.value = dueDate.value = dueTime.value = '';
    useTitle.hidden = true;
    syncReference();
    image.hidden = true; image.removeAttribute('src');
  }
  let replacing;
  body.onbeforeinput = event => {
    replacing = event.inputType === 'insertFromPaste' && body.value && body.selectionStart === 0 &&
      body.selectionEnd === body.value.length ? normalizedText(body.value) : undefined;
  };
  body.oninput = event => {
    if (event.inputType === 'insertFromPaste' && replacing !== undefined && replacing !== normalizedText(body.value)) {
      clearSelectionMetadata();
    }
    replacing = undefined;
    showTitle();
  };

  async function preview(files) {
    if (fields.disabled) return;
    const item = files[0];
    clearSelectionMetadata(); body.value = ''; fields.disabled = true;
    try {
      if (files.length !== 1 || item.size > 5 * 1024 * 1024) throw new Error('Select one file up to 5 MB.');
      if (['image/png', 'image/jpeg', 'image/webp'].includes(item.type)) {
        const reader = new FileReader();
        await new Promise((resolve, reject) => {
          reader.onload = resolve; reader.onerror = () => reject(new Error('Could not read the image.'));
          reader.readAsDataURL(item);
        });
        image.src = reader.result; image.hidden = false; body.value = '';
      } else if (/\.(txt|md)$/iu.test(item.name) && item.size <= 64000) {
        const text = await item.text();
        if (text.length > 16000 || text.includes('\0')) throw new Error('Select up to 16,000 characters of plain text.');
        body.value = text; showTitle();
      } else throw new Error('Select a text, Markdown, PNG, JPEG or WebP file.');
    } catch (error) { status.textContent = error.message; }
    finally { fields.disabled = false; file.value = ''; }
  }
  file.onchange = () => preview(file.files);
  fields.ondragover = event => event.preventDefault();
  fields.ondrop = event => {
    event.preventDefault();
    if (fields.disabled) return;
    if (event.dataTransfer.files.length) void preview(event.dataTransfer.files);
    else {
      clearSelectionMetadata(); body.value = '';
      const list = event.dataTransfer.getData('text/uri-list');
      if (list) {
        const urls = list.split(/\r?\n/u).filter(line => line && !line.startsWith('#'));
        if (urls.length !== 1) { status.textContent = 'Drop one original link at a time.'; return; }
        try { validateSourceLink(urls[0]); }
        catch (error) { status.textContent = error.message; return; }
        link.value = urls[0]; syncReference();
        status.textContent = 'Check the original link before applying this selection.';
      }
      body.value = event.dataTransfer.getData('text/plain') || link.value;
      showTitle();
    }
  };

  let retry;
  form.onsubmit = async event => {
    event.preventDefault();
    if (fields.disabled || !active()) return;
    if (route.value === 'ignore') {
      form.oninput(); form.reset(); syncReference(); image.removeAttribute('src'); image.hidden = true; showTiming();
      retry = undefined; status.textContent = 'Ignored. Nothing saved.'; return;
    }
    const sourceUrl = link.value.trim() || undefined;
    const text = body.value.trim() || sourceUrl;
    const topicId = topic.value;
    if (!route.value || !topicId || !text || route.value === 'plan' && !when.value) {
      status.textContent = 'Choose a destination, Topic and text or link. Planner needs a time.'; return;
    }
    const itemRef = sourceUrl || reference.disabled ? '' : reference.value.trim().normalize('NFC');
    let deadline;
    try {
      validateSelection(channel.value, title.value, sourceUrl, text);
      if (containsCredential(itemRef)) throw new Error('Leave out passwords and verification codes.');
      if (dueTime.value && !dueDate.value) throw new Error('Choose a due date for this time.');
      if (dueDate.value) {
        const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
        if (dueTime.value) {
          const choices = resolveBillActionLocalTime({ localDateTime: dueDate.value + 'T' + dueTime.value, timeZone });
          if (choices.length !== 1) throw new Error('That local time repeats or does not exist. Check the deadline or keep only the date.');
          deadline = { dueAt: new Date(choices[0].reviewAt).toISOString() };
        } else deadline = { dueDate: dueDate.value, dueTimeZone: timeZone };
      }
    }
    catch (error) { status.textContent = error.message; return; }
    fields.disabled = true;
    status.textContent = 'Saving…';
    try {
      // The optional reference stays local. Keep previous unreferenced digests stable.
      const sharedDigest = await fingerprint(text, itemRef);
      const common = { schemaVersion: 1, topicId };
      const request = async (method, params) => {
        if (!active()) throw new Error();
        return unwrap(await host.request('command-center.v1.' + method, params));
      };
      let message;
      if (route.value === 'note') {
        // Direct Note creation is excluded by the installed release policy.
        const destination = dashboard.topics.find(item => item.topicId === topicId);
        if (!destination || !active()) throw new Error();
        const quoted = [title.value.trim(), channel.value + ' · ' + (sourceUrl ?? 'No original link supplied'), '', text]
          .join('\n').replaceAll('\r', '\n').split('\n').map(line => '    ' + line).join('\n');
        draft.value = quoted + '\n'; draft.hidden = false;
        status.textContent = 'Draft for ' + (destination.name ?? topicId) + '. Copy it before leaving. Direct Note creation is disabled. Nothing saved.';
        draft.focus(); draft.select(); return;
      } else {
        const params = { ...common, ...deadline, captureKind: 'task', title: title.value.trim(), sharedDigest, channel: channel.value,
          ...(sourceUrl ? { sourceUrl } : {}), ...(route.value === 'plan' ? { plannedAt: new Date(when.value).toISOString() } : {}) };
        const key = JSON.stringify(params);
        if (retry?.key !== key) retry = { key, params: { ...params, captureId: crypto.randomUUID(), logicalOperationId: crypto.randomUUID(), capturedAt: new Date().toISOString() } };
        const result = await request('open-loops.capture', retry.params);
        if (!result?.loop?.loopId || result.loop.topicId !== topicId) throw new Error();
        message = result.disposition === 'duplicate' || result.loop.revision > 1 ? 'Matched an existing task. Check its status and schedule.'
          : route.value === 'plan' ? 'Scheduled in Planner.' : 'Captured in Attention.';
      }
      if (active()) await load(message);
    } catch { status.textContent = 'Save unconfirmed. Check the Topic and retry the same selection.'; }
    finally { fields.disabled = false; }
  };
}
