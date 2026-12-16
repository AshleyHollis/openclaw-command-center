import { readNativeNote } from './note-read.mjs';
const dispositions = { create: 'New card', revise: 'Revise existing card', preserve: 'Keep existing card', blocked: 'Blocked',
  deferred: 'Deferred', unavailable: 'No existing card to revise' };
const revisionReasons = { 'no-existing-card': 'No existing card to revise.', 'different-conversation': 'This card belongs to another Conversation.',
  finished: 'Keep the completed or skipped history.', 'changed-outside-plan': 'Keep the changes already made to this card.',
  'reminder-change-requires-review': 'Review the linked Reminder separately to change the notification.',
  'different-linked-note': 'Keep the original linked Note.', unchanged: 'The selected fields are unchanged.',
  blocked: 'A dependency is still blocked.', deferred: 'This step is deferred.' };
const reminderStatuses = { scheduled: 'Scheduled', unavailable: 'Unavailable', unknown: 'Outcome unknown',
  conflict: 'Needs review', 'not-applied': 'Unscheduled', partial: 'Partially scheduled' };

export function mountAttentionPlanReview(container, { host, signal, topicId, conversation, resolveConversation, current, attempts, listNotes = () => [] }) {
  const lifetime = new AbortController();
  const active = AbortSignal.any([signal, lifetime.signal]);
  const document = container.ownerDocument;
  const el = (tag, text) => { const node = document.createElement(tag); if (text !== undefined) node.textContent = text; return node; };
  const button = text => { const node = el('button', text); node.type = 'button'; node.className = 'btn btn--sm'; return node; };
  const section = el('section'); section.setAttribute('aria-label', 'Attention plan review');
  const title = el('h3', 'Attention plan review'); title.tabIndex = -1;
  const status = el('p'); status.setAttribute('role', 'status');
  const preview = el('ol'), receipt = el('ul');
  const load = button('Load plan from Chat'), confirm = button('Confirm cards and reminders'), update = button('Preview edits');
  const details = el('details'); const label = el('label', 'Attention draft JSON');
  const editor = el('textarea'); editor.rows = 8; editor.maxLength = 65536; label.append(editor);
  details.append(el('summary', 'Edit draft'), label, update);
  const batch = el('details');
  const source = el('select'); source.setAttribute('aria-label', 'Capture source');
  const fetchLines = button('Show source lines'), selected = el('fieldset'), prepare = button('Preview selected tasks');
  const sourceStatus = el('p'); sourceStatus.setAttribute('role', 'status');
  prepare.disabled = true;
  batch.append(el('summary', 'Capture tasks from Chat or a Note'), source, fetchLines, sourceStatus, selected, prepare);
  section.append(title, el('p', conversation.displayName), load, batch, status, preview, details, confirm, receipt);
  container.append(section);

  const scope = JSON.stringify([topicId, conversation.referenceId, conversation.sessionId]);
  const previous = attempts.get(scope);
  let reviewed = previous?.reviewed, attempt = previous?.input, busy = false, finished = false;
  const readable = () => !active.aborted && current() && host.connection.connected && host.connection.canRead;
  const writable = () => readable() && host.connection.canWrite;
  const syncControls = () => {
    const locked = busy || Boolean(attempt && !finished);
    source.disabled = fetchLines.disabled = selected.disabled = locked || !readable();
    prepare.disabled = selected.disabled || !selected.querySelector('input:checked');
    load.disabled = locked || !readable(); editor.disabled = locked; update.disabled = locked || !readable();
    confirm.hidden = !reviewed || finished;
    confirm.disabled = busy || !writable() || !reviewed?.steps.some(step => ['create', 'revise'].includes(step.disposition));
    confirm.textContent = attempt && !finished ? 'Retry same confirmation' : 'Confirm cards and reminders';
  };
  const unsubscribe = host.subscribe(syncControls);
  active.addEventListener('abort', () => { unsubscribe(); section.remove(); }, { once: true });
  function showReview(result) {
    const notes = new Map(result.notes.map(row => [row.stepId, row.note]));
    const titles = new Map(result.steps.map(step => [step.stepId, step.title]));
    preview.replaceChildren(...result.steps.map(step => {
      const row = el('li'); row.append(el('h4', step.title), el('p', dispositions[step.disposition]), el('p', `Complete when ${step.completionCondition}`));
      if (step.dependsOn.length) row.append(el('p', `Depends on ${step.dependsOn.map(id =>
        `${titles.get(id) ?? id}${step.completedDependencies?.includes(id) ? ' (completed)' : ''}`).join(', ')}`));
      if (step.reason) row.append(el('p', revisionReasons[step.reason] ?? step.reason));
      const times = el('dl');
      for (const [name, value] of [['Planned', step.planned], ['Due', step.due], ['Proposed notification', step.notification]]) times.append(el('dt', name), el('dd', value));
      row.append(times);
      const note = notes.get(step.stepId);
      if (note) row.append(el('p', [note.name, note.heading].filter(Boolean).join(' · ')));
      if (step.loopId) {
        addReminderStatus(row, step.loopId, reviewed.identity);
        addOutcomeControl(row, step.loopId, reviewed.identity);
      }
      if (step.series) addStopAction(row, step.series, reviewed.identity);
      return row;
    }));
  }
  async function review(draft) {
    if (!readable() || busy || attempt && !finished) return;
    busy = true; finished = false; attempt = undefined; reviewed = undefined; preview.replaceChildren(); receipt.replaceChildren();
    syncControls(); status.textContent = 'Reading the Attention draft…';
    try {
      const target = await resolveConversation();
      if (!readable()) return;
      const identity = { schemaVersion: 1, sessionKey: target.sessionKey, sessionId: conversation.sessionId };
      const { result } = await host.request('command-center.v1.attention.plan-preview', { ...identity, ...(draft === undefined ? {} : { draft }) });
      if (!readable()) return;
      if (result?.status !== 'draft-preview' || result.topic?.topicId !== topicId) throw new Error('The reviewed Topic changed.');
      reviewed = { ...result, identity }; editor.value = JSON.stringify(result.draft, null, 2); showReview(result);
      status.textContent = '';
    } catch (error) { if (readable()) status.textContent = error?.message || 'The Attention draft is unavailable.'; }
    finally { busy = false; syncControls(); }
  }
  let noteChoices = [], selectedNote;
  const invalidateReview = () => {
    reviewed = undefined; attempt = undefined; finished = false;
    editor.value = ''; preview.replaceChildren(); receipt.replaceChildren(); status.textContent = '';
    syncControls();
  };
  const resetSelection = () => {
    invalidateReview();
    selected.replaceChildren(); selectedNote = undefined; sourceStatus.textContent = '';
    prepare.disabled = true;
  };
  const matchesChoice = (choice, note) => choice && note && choice.referenceId === note.sourceReference.referenceId &&
    choice.path === note.path && choice.revision === note.revision;
  // A Topic cursor only appends to its validated snapshot. Keep existing
  // option nodes, checked lines and edits intact as later pages arrive.
  function refreshNotes() {
    if ((!batch.open && !source.options.length) || !readable()) return;
    if (!source.options.length) source.append(el('option', 'Chat · recent assistant replies'));
    const notes = listNotes();
    // If the snapshot was invalidated, do not reuse a position for a
    // different Note or let the browser silently select Chat.
    let nextIndex = source.selectedIndex;
    if (noteChoices.some((choice, index) => !matchesChoice(choice, notes[index]))) {
      const previous = source.selectedIndex;
      const chosen = noteChoices[previous - 1];
      source.options.length = 1;
      noteChoices = [];
      const match = notes.findIndex(note => matchesChoice(chosen, note));
      nextIndex = previous === 0 ? 0 : match < 0 ? -1 : match + 1;
      if (nextIndex < 0) {
        selected.replaceChildren(); selectedNote = undefined; prepare.disabled = true;
        sourceStatus.textContent = 'Source unavailable. Refresh the Topic and try again.';
      }
    }
    // Local saves update catalog rows in place. Pin each offered revision.
    for (const note of notes.slice(noteChoices.length)) {
      noteChoices.push({ path: note.path, revision: note.revision, referenceId: note.sourceReference.referenceId });
      source.append(el('option', note.path));
    }
    if (source.selectedIndex !== nextIndex) source.selectedIndex = nextIndex;
  }
  batch.ontoggle = refreshNotes;
  source.onchange = resetSelection;
  selected.onchange = invalidateReview;
  fetchLines.onclick = async () => {
    if (!readable() || fetchLines.disabled || source.selectedIndex < 0) return;
    resetSelection();
    const index = source.selectedIndex;
    const note = noteChoices[index - 1];
    busy = true; syncControls();
    try {
      let text;
      if (index !== 0) {
        if (!note || !listNotes().some(row => matchesChoice(note, row))) throw new Error();
        const descriptor = { topicId, referenceId: note.referenceId, observedRevision: note.revision };
        text = (await readNativeNote(host, { ...descriptor, path: note.path, sourceKind: 'note' })).text;
        if (!readable() || !listNotes().some(row => matchesChoice(note, row))) throw new Error();
        selectedNote = { referenceId: descriptor.referenceId, observedRevision: descriptor.observedRevision };
      } else {
        const target = await resolveConversation();
        if (!readable()) return;
        const { result } = await host.request('command-center.v1.conversation-plans.messages', {
          schemaVersion: 1, topicId, referenceId: conversation.referenceId
        });
        if (!Array.isArray(result?.messages) || result.messages.some(({ source, text }) =>
          source?.topicId !== topicId || source.referenceId !== conversation.referenceId ||
          source.sessionId !== conversation.sessionId || source.sessionKey !== target.sessionKey ||
          !source.messageId || !source.messageDigest || typeof text !== 'string')) throw new Error();
        text = result.messages.slice().reverse().map(message => message.text).join('\n');
      }
      if (!readable()) return;
      const lines = new Set();
      for (const raw of text.split(/\r?\n/u)) {
        const line = raw.replace(/^\s*[-*]\s+(?:\[ \]\s+)?/u, '').trim();
        if (line && line.length <= 300 && !/^(?:#|\[[xX]\])|^\d{4,8}$|\b(?:otp|passcode|password|(?:sms|login|auth|verification|security|access|one[- ]time)[- ](?:pin|code|password)|(?:pin|code)\s*(?:is|:|=)?\s*\d{4,8})\b/iu.test(line)) lines.add(line);
        if (lines.size === 100) break;
      }
      sourceStatus.textContent = lines.size ? 'Select up to 20 lines to review. Showing up to 100 distinct lines of 300 characters or fewer.' : 'No eligible lines found.';
      for (const line of lines) {
        const label = el('label'); label.style.display = 'block';
        const check = el('input'); check.type = 'checkbox'; check.value = line;
        label.append(check, ' ', line); selected.append(label);
      }
    } catch { if (readable()) sourceStatus.textContent = 'Source unavailable. Refresh the Topic and try again.'; }
    finally { busy = false; if (readable()) syncControls(); }
  };
  const digest = async value => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',
    new TextEncoder().encode(JSON.stringify(value)))), byte => byte.toString(16).padStart(2, '0')).join('');
  prepare.onclick = async () => {
    if (!readable() || prepare.disabled) return;
    const lines = Array.from(selected.querySelectorAll('input:checked'), item => item.value);
    if (!lines.length || lines.length > 20) { sourceStatus.textContent = 'Choose between 1 and 20 lines.'; return; }
    busy = true; syncControls();
    const preparedNote = selectedNote;
    let draft;
    try {
      const planId = await digest(['selected-lines', scope, preparedNote?.referenceId]);
      const steps = await Promise.all(lines.map(async line => ({
        stepId: await digest([planId, line]), title: line, completionCondition: line,
        due: { kind: 'none' }, reminder: { kind: 'none' }, ...(preparedNote ? { note: preparedNote } : {})
      })));
      draft = { planId, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, steps };
    } catch { sourceStatus.textContent = 'Could not prepare the selected tasks.'; }
    finally { busy = false; if (readable()) syncControls(); }
    if (draft && selectedNote === preparedNote && readable()) await review(draft);
  };
  load.onclick = () => void review();
  update.onclick = () => {
    let draft;
    try { draft = JSON.parse(editor.value); }
    catch { status.textContent = 'Enter valid draft JSON before previewing.'; return; }
    void review(draft);
  };
  editor.oninput = () => { reviewed = undefined; finished = false; attempt = undefined; preview.replaceChildren(); receipt.replaceChildren(); status.textContent = 'Preview the edited draft before confirming.'; syncControls(); };
  function addReminderStatus(item, loopId, identity) {
    const check = button('Check reminder status');
    const loadDraft = button('Load notification change from Chat'); loadDraft.hidden = !writable();
    const summary = el('p'); summary.setAttribute('role', 'status');
    const rows = el('ul');
    const next = button('More occurrences'); next.hidden = true;
    const repair = button('Approve notification repair'); repair.hidden = true;
    const repairScope = el('p'); repairScope.hidden = true;
    const repairStatus = el('p'); repairStatus.setAttribute('role', 'status');
    let repairBasis, stopBasis;
    let offset = 0;
    async function loadPage(start, fromChat = false) {
      if (!readable() || check.disabled) return;
      check.disabled = true; next.disabled = true; loadDraft.disabled = true;
      try {
        const { result } = await host.request('command-center.v1.attention.plan-reminder-status',
          { ...identity, loopId, offset: start, ...(fromChat ? { fromChat } : {}) });
        if (!readable() || !item.isConnected) return;
        if (result?.topicId !== topicId || result.loopId !== loopId) throw new Error('The exact reminder status is unavailable.');
        summary.textContent = `Card status: ${result.cardState}${result.occurrences.length ? '' : '. No native reminder occurrences.'}`;
        if (start === 0) rows.replaceChildren();
        for (const row of result.occurrences) {
          const occurrence = el('li', `${row.at} · Schedule: ${row.schedule.replaceAll('-', ' ')} · Run: ${row.execution.replaceAll('-', ' ')} · Delivery: ${row.delivery.replaceAll('-', ' ')}`);
          if (writable()) {
            addReminderReschedule(occurrence, row, identity, loopId,
              row.occurrenceAt === result.proposedOccurrenceAt ? result.proposedAt : undefined);
            addReminderSkip(occurrence, row, identity, loopId);
          }
          rows.append(occurrence);
        }
        offset = result.nextOffset;
        next.hidden = offset === null;
        const scope = result.repairScope;
        repairBasis = scope?.occurrenceCount > 0 ? result.repair : undefined;
        stopBasis = result.stop;
        repair.textContent = stopBasis ? 'Retry reminder stop' : 'Approve notification repair';
        repair.hidden = !(repairBasis || stopBasis) || !writable();
        repairScope.hidden = repair.hidden || Boolean(stopBasis);
        if (!repairScope.hidden) {
          const date = new Intl.DateTimeFormat(undefined, { timeZone: scope.timeZone || 'UTC',
            dateStyle: 'medium', timeStyle: 'short' });
          const first = date.format(new Date(scope.firstAt));
          const last = date.format(new Date(scope.lastAt));
          repairScope.textContent = scope.occurrenceCount === 1
            ? `Check the notification for ${first} (${scope.timeZone}) and schedule it in Chat if missing.`
            : `Check all ${scope.occurrenceCount} future notifications from ${first} to ${last} (${scope.timeZone}) and schedule any that are missing in Chat.`;
        }
        repair.disabled = false;
      } catch (error) { if (readable()) summary.textContent = error?.message || 'Reminder status is unavailable.'; }
      finally { check.disabled = false; next.disabled = false; loadDraft.disabled = false; }
    }
    check.onclick = () => void loadPage(0);
    loadDraft.onclick = () => { if (writable()) void loadPage(0, true); };
    next.onclick = () => void loadPage(offset);
    repair.onclick = async () => {
      if (!writable() || !(repairBasis || stopBasis) || repair.disabled) return;
      repair.disabled = true;
      try {
        const method = stopBasis ? 'command-center.v1.attention.plan-reminders-stop' : 'command-center.v1.attention.plan-reminder-repair';
        const { result } = await host.request(method, { ...identity, ...(stopBasis ?? repairBasis), loopId, logicalOperationId: crypto.randomUUID() });
        if (!readable() || !item.isConnected) return;
        if (result?.loopId !== loopId || result.topicId !== topicId) throw new Error('The Reminder receipt is unavailable.');
        repairStatus.textContent = result.status === 'stopped' ? 'Linked reminders stopped.'
          : result.status === 'scheduled' ? 'Notifications verified.' : `Pending notifications: ${result.status.replaceAll('-', ' ')}.`;
        await loadPage(0);
      } catch (error) {
        if (readable()) repairStatus.textContent = error?.message || 'The pending notification could not be verified.';
      } finally { repair.disabled = false; }
    };
    item.append(check, loadDraft, summary, rows, next, repairScope, repair, repairStatus);
  }
  function addReminderReschedule(item, row, identity, loopId, proposedAt) {
    const key = JSON.stringify(['reschedule', topicId, identity.sessionId, loopId, row.occurrenceAt ?? null]);
    let pending = attempts.get(key);
    if (!row.reschedule && !pending) return;
    const section = el('details');
    const label = el('label', 'New notification time (UTC)');
    const time = el('input'); time.type = 'datetime-local'; label.append(time);
    const save = button('Confirm notification time');
    const status = el('p'); status.setAttribute('role', 'status');
    const timing = row.timeZone ? `Choose a later time on the same day in ${row.timeZone}.` : 'The card keeps its due date.';
    section.append(el('summary', row.occurrenceAt ? 'Snooze this notification' : 'Reschedule notification'), el('p', timing), label, save, status);
    item.append(section);
    function showPending() {
      time.disabled = Boolean(pending);
      save.textContent = pending ? 'Retry same reschedule' : 'Confirm notification time';
    }
    time.value = new Date(pending?.at ?? proposedAt ?? row.at).toISOString().slice(0, 16);
    section.open = Boolean(pending || proposedAt);
    showPending();
    save.onclick = async () => {
      if (!writable() || save.disabled) return;
      if (!pending) {
        const epoch = Date.parse(`${time.value}Z`);
        if (!Number.isFinite(epoch) || epoch <= Date.now()) { status.textContent = 'Choose a future notification time in UTC.'; return; }
        pending = { ...identity, ...row.reschedule, loopId, logicalOperationId: crypto.randomUUID(),
          ...(row.occurrenceAt ? { occurrenceAt: row.occurrenceAt } : {}), at: new Date(epoch).toISOString() };
        attempts.set(key, pending);
      }
      showPending(); save.disabled = true;
      try {
        const { result } = await host.request('command-center.v1.attention.plan-reminder-reschedule', pending);
        if (!readable() || !item.isConnected) return;
        if (result?.loopId !== loopId || result.topicId !== topicId || result.at !== pending.at ||
            result.occurrenceAt !== pending.occurrenceAt) throw new Error('The Reminder receipt is unavailable.');
        if (result.status !== 'rescheduled') {
          status.textContent = 'The change is unconfirmed. Retry the same reschedule.';
          save.disabled = false;
          return;
        }
        attempts.delete(key);
        status.textContent = `Notification rescheduled to ${result.at}.`;
      } catch (error) {
        if (!readable()) return;
        if (['conflict', 'invalid-request'].includes(error?.code)) {
          attempts.delete(key);
          status.textContent = 'Check the current Reminder status before trying again.';
        } else {
          status.textContent = 'The change is unconfirmed. Retry the same reschedule.';
          save.disabled = false;
        }
      }
    };
  }
  function addReminderSkip(item, row, identity, loopId) {
    const occurrenceAt = row.occurrenceAt ?? row.at;
    const key = JSON.stringify(['skip', topicId, identity.sessionId, loopId, occurrenceAt]);
    let pending = attempts.get(key);
    if (!row.skip && !pending) return;
    const skip = button(pending ? 'Retry skipping this notification' : 'Skip this notification');
    const status = el('p'); status.setAttribute('role', 'status');
    skip.onclick = async () => {
      if (!writable() || skip.disabled) return;
      pending ??= { ...identity, ...row.skip, loopId, occurrenceAt, logicalOperationId: crypto.randomUUID() };
      attempts.set(key, pending);
      skip.disabled = true;
      try {
        const { result } = await host.request('command-center.v1.attention.plan-reminder-skip', pending);
        if (!readable() || !item.isConnected) return;
        if (result?.topicId !== topicId || result.loopId !== loopId || result.occurrenceAt !== occurrenceAt || result.status !== 'skipped') {
          throw new Error('The skip outcome is unconfirmed.');
        }
        attempts.delete(key);
        status.textContent = 'Notification skipped.';
      } catch (error) {
        if (!readable() || !item.isConnected) return;
        if (['conflict', 'unavailable', 'invalid-request'].includes(error?.code)) {
          attempts.delete(key);
          status.textContent = 'Check the current reminder status before trying again.';
        } else {
          status.textContent = 'The skip outcome is unconfirmed. Retry the same skip.';
          skip.textContent = 'Retry skipping this notification';
          skip.disabled = false;
        }
      }
    };
    item.append(skip, status);
  }
  function addOutcomeControl(item, loopId, identity) {
    const open = button('Review outcome from Chat');
    const panel = el('section'); panel.hidden = true; panel.setAttribute('aria-label', 'Attention outcome');
    const label = el('label', 'Outcome report');
    const editor = el('textarea'); editor.rows = 7; editor.maxLength = 10000; label.append(editor);
    const target = el('p');
    const feedback = el('p'); feedback.setAttribute('role', 'status');
    const save = button('Confirm and record outcome');
    panel.append(target, label, save, feedback); item.append(open, panel);
    const key = JSON.stringify(['outcome', topicId, identity.sessionId, loopId]);
    let draft, submitted = attempts.get(key);
    open.onclick = async () => {
      if (!readable() || open.disabled) return;
      open.disabled = true;
      try {
        const { result } = await host.request('command-center.v1.attention.plan-outcome-draft', { ...identity, loopId });
        if (!readable() || !item.isConnected) return;
        if (result?.loopId !== loopId || result.topicId !== topicId) throw new Error('The exact outcome draft is unavailable.');
        draft = result;
        if (result.noteRecovery && submitted?.report) { submitted = undefined; attempts.delete(key); }
        editor.value = JSON.stringify(result.noteRecovery?.entry ?? submitted?.report ?? result.report ?? { kind: 'done', detail: '' }, null, 2);
        editor.disabled = Boolean(submitted || result.noteRecovery); save.disabled = !writable(); save.hidden = false;
        save.textContent = result.noteRecovery ? 'Confirm Pool Log save' : submitted ? 'Retry same outcome' : 'Confirm and record outcome';
        target.textContent = result.note ? `Linked Pool Log or Note: ${result.note.name}` : '';
        panel.hidden = false;
        editor.focus();
      } catch (error) { if (readable()) { panel.hidden = false; save.disabled = true; feedback.textContent = error?.message || 'The outcome review is unavailable.'; } }
      finally { open.disabled = false; }
    };
    save.onclick = async () => {
      if (!writable() || save.disabled || !draft) return;
      if (!submitted) {
        if (draft.noteRecovery) {
          const { entry: _entry, ...basis } = draft.noteRecovery;
          submitted = { ...identity, ...basis, loopId, logicalOperationId: crypto.randomUUID() };
        } else {
          let report;
          try { report = JSON.parse(editor.value); }
          catch { feedback.textContent = 'Enter valid outcome JSON before confirming.'; return; }
          submitted = { ...identity, loopId, logicalOperationId: crypto.randomUUID(), expectedRevision: draft.revision,
            expectedTopicRevision: draft.topicRevision, report };
        }
        attempts.set(key, submitted);
      }
      save.disabled = true; editor.disabled = true;
      try {
        const method = submitted.report ? 'command-center.v1.attention.plan-outcome' : 'command-center.v1.attention.plan-outcome-note-recovery';
        const { result } = await host.request(method, submitted);
        if (!readable() || !item.isConnected) return;
        if (result?.loopId !== loopId || result.topicId !== topicId || result.status !== 'outcome-recorded') throw new Error('The outcome receipt is unavailable.');
        const pool = result.poolLog.status;
        const stop = result.reminderStopStatus;
        feedback.textContent = pool === 'none' ? `Card outcome recorded · ${result.state}.`
          : `Card outcome recorded · ${result.state}. Pool Log: ${pool === 'applied' ? 'entry saved' : pool.replaceAll('-', ' ')}.`;
        if (stop) feedback.textContent += stop === 'stopped' ? ' Linked reminders stopped.'
          : ' Linked reminder stop is unconfirmed. Retry the same outcome.';
        if (pool === 'conflict') feedback.textContent += ' Reopen the outcome review to check the current Pool Log.';
        if ((pool === 'applied' || pool === 'none') && (!stop || stop === 'stopped')) {
          attempts.delete(key); submitted = undefined; save.hidden = true;
        }
      } catch (error) {
        if (!readable()) return;
        if (['conflict', 'invalid-request'].includes(error?.code)) {
          attempts.delete(key); submitted = undefined; editor.disabled = false;
          feedback.textContent = error.message || 'Review the current card before recording the outcome.';
        } else feedback.textContent = 'The outcome receipt is unavailable. Retry the same outcome.';
      } finally {
        save.disabled = !writable();
        save.textContent = submitted ? 'Retry same outcome' : draft.noteRecovery ? 'Confirm Pool Log save' : 'Confirm and record outcome';
      }
    };
  }
  function addDailyReminderControls(item, step, identity) {
    const occurrences = step.reminder?.occurrences;
    if (!occurrences?.length || !step.loopId || !Number.isSafeInteger(step.revision)) return;
    const scheduled = occurrences.filter(occurrence => occurrence.status === 'scheduled').length;
    item.append(el('p', `${scheduled} of ${occurrences.length} notifications scheduled`));
    addStopAction(item, step, identity);
  }
  function addStopAction(item, step, identity) {
    const stop = button(step.stopRecorded ? 'Check daily reminder stop' : 'Stop daily reminders');
    const feedback = el('p'); feedback.setAttribute('role', 'status');
    const input = { ...identity, loopId: step.loopId, expectedRevision: step.revision, logicalOperationId: crypto.randomUUID() };
    stop.onclick = async () => {
      if (!writable() || stop.disabled) return;
      stop.disabled = true;
      try {
        const { result } = await host.request('command-center.v1.attention.plan-reminders-stop', input);
        if (!readable()) return;
        if (result?.loopId !== input.loopId || result.topicId !== topicId || !['stopped', 'partial'].includes(result.status)) throw new Error('The reminder stop receipt is unavailable.');
        if (result.status === 'stopped') {
          stop.hidden = true;
          feedback.textContent = 'Daily reminders stopped.';
        } else feedback.textContent = 'Some reminders still need a verified stop. Retry the same stop to check them.';
      } catch (error) { if (readable()) feedback.textContent = error?.message || 'Daily reminder stop could not be verified.'; }
      finally { if (readable()) stop.disabled = false; }
    };
    item.append(stop, feedback);
  }
  confirm.onclick = async () => {
    if (!writable() || busy || !reviewed || finished) return;
    attempt ??= { ...reviewed.identity, expectedTopicRevision: reviewed.topic.revision, draft: reviewed.draft,
      previewDigest: reviewed.previewDigest, logicalOperationId: crypto.randomUUID() };
    attempts.set(scope, { input: attempt, reviewed });
    busy = true; syncControls(); status.textContent = 'Confirming the reviewed plan…';
    try {
      const { result } = await host.request('command-center.v1.attention.plan-confirm', attempt);
      if (!readable()) return;
      if (result?.status !== 'cards-recorded' || result.topicId !== topicId || result.planId !== reviewed.planId) throw new Error('The confirmation receipt is unavailable.');
      const titles = new Map(reviewed.steps.map(step => [step.stepId, step.title]));
      receipt.replaceChildren(...result.steps.map(step => {
        const labels = { created: 'Card saved', revised: 'Existing card revised', preserved: 'Existing card kept', blocked: 'Blocked',
          deferred: 'Deferred', unavailable: 'No existing card to revise' };
        const reminder = reminderStatuses[step.reminder?.status];
        const item = el('li', `${titles.get(step.stepId) ?? step.stepId} · ${labels[step.status]}${reminder ? ` · Reminder ${reminder.toLowerCase()}` : ''}`);
        if (step.loopId) {
          addReminderStatus(item, step.loopId, reviewed.identity);
          addOutcomeControl(item, step.loopId, reviewed.identity);
        }
        addDailyReminderControls(item, step, reviewed.identity);
        if (step.note) {
          const open = button(['Open', step.note.name, step.note.heading ? `· ${step.note.heading}` : ''].filter(Boolean).join(' '));
          open.onclick = () => { if (readable()) host.navigation.openPage({ id: 'topic', params: { topicId,
            attentionNoteReferenceId: step.note.referenceId, attentionNoteRevision: step.note.observedRevision,
            ...(step.note.heading ? { attentionNoteHeading: step.note.heading } : {}) } }); };
          item.append(' ', open);
        }
        return item;
      }));
      finished = !result.steps.some(step => step.reminder?.status === 'unknown' || step.reminder?.occurrences?.some(occurrence => occurrence.status === 'unknown'));
      if (finished) attempts.delete(scope);
      status.textContent = finished ? 'Confirmation received.' : 'Cards are saved. Check the same confirmation to recover the reminder receipt.';
    } catch (error) {
      if (!readable()) return;
      if (['conflict', 'invalid-request'].includes(error?.code)) {
        attempts.delete(scope);
        reviewed = undefined; attempt = undefined;
        status.textContent = error.message || 'The plan changed. Review it again to confirm.';
      } else status.textContent = 'Confirmation could not be verified. Retry the same confirmation to recover its receipt.';
    } finally {
      busy = false;
      syncControls();
    }
  };
  syncControls(); title.focus();
  if (previous) {
    editor.value = JSON.stringify(reviewed.draft, null, 2);
    showReview(reviewed);
    status.textContent = 'Retry the same confirmation to recover its receipt.';
  } else void review();
  return { refreshNotes, dispose: () => lifetime.abort() };
}
