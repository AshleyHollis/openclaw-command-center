import { createTopicKnowledgeReader, knowledgeRecordUrl, readVerifiedKnowledgeText, sameKnowledgeScope } from './topic-knowledge.mjs';
import { maxSavingsComparisonBytes, parseSavingsComparisons, savedSavingsReviewDue, savingsRefreshLabel, savingsReviewTiming } from './savings-comparison.mjs';
import { mountSavingsCollectionSettings } from './savings-collection-settings.mjs';

const identity = ({ agent, vault, recordId, sha256 }) => JSON.stringify([agent, vault, recordId, sha256]);
const watchedVersion = ({ scope, locator }) => ({ ...scope, recordId: locator.id, sha256: locator.sha256 });
const result = response => response.result ?? response;

export function mountSavingsWatch(doc, { host, signal, topicId, topicRevision, today: localDay, onPreview, onStatus }) {
  const reader = createTopicKnowledgeReader(host, signal);
  const pageUrl = doc.defaultView.location.href;
  const node = (tag, content) => {
    const element = doc.createElement(tag);
    if (content !== undefined) element.textContent = content;
    return element;
  };
  const status = node('p');
  status.setAttribute('role', 'status');
  const root = node('div');
  const form = node('fieldset');
  const first = node('input');
  first.type = 'date';
  first.value = localDay;
  const interval = node('input');
  interval.type = 'number';
  interval.min = '1';
  interval.max = '365';
  interval.step = '1';
  interval.value = '30';
  const field = (name, input) => {
    const label = node('label', name);
    input.setAttribute('aria-label', name);
    label.append(input);
    return label;
  };
  const button = (label, run) => {
    const control = node('button', label);
    control.type = 'button';
    control.addEventListener('click', run, { signal });
    return control;
  };
  const settings = node('p');
  const list = node('ul');
  const timely = node('ul');
  const upcoming = node('div');
  upcoming.className = 'cc-savings-upcoming';
  upcoming.append(node('h3', 'Coming up across watched sources'), timely);
  let revision;
  let today = localDay;
  let cadence;
  let retailerCollection;
  let timeZone;
  let pending;
  let selected;
  let entries = [];
  let generation = 0;
  let busy = false;
  const readable = () => !signal.aborted && host.connection.connected && host.connection.canRead;
  const writable = () => readable() && host.connection.canWrite && Number.isSafeInteger(topicRevision);
  const canChange = () => writable() && Number.isSafeInteger(revision) && !pending && !busy;
  const owned = run => readable() && run === generation;
  const reload = button('Refresh watched sources', () => void perform());
  const selectedReplacement = source => source && entries.find(entry =>
    entry.replacements?.some(candidate => identity(watchedVersion(candidate)) === identity(source)));
  const watchNote = node('p');
  watchNote.setAttribute('role', 'status');
  const watch = button('Watch this attachment', () => {
    if (!selected) return;
    const source = watchedVersion(selected);
    const replacement = selectedReplacement(source);
    if (replacement) change({ action: 'replace', source, previousSource: replacement.source });
    else if (!selected.data.refresh) change({ action: 'watch', source });
  });
  const retry = button('Retry saving review settings', () => void perform(pending));
  const save = button('Save review cadence', () => {
    if (!first.reportValidity() || !interval.reportValidity()) return;
    change({ action: 'cadence', anchorOn: first.value, everyDays: interval.valueAsNumber });
  });
  const pause = button('Pause periodic review', () => change({ action: 'pause' }));
  const done = button('Mark review complete today', () => change({ action: 'reviewed', reviewedOn: today }));
  first.required = interval.required = true;
  form.append(node('legend', 'Review cadence'), node('p', 'Finances shows the review date when you open it.'),
    field('First review', first), field('Days between reviews', interval), save, pause, done);
  const nativeReminder = mountNativeSavingsReminder({
    host, signal, topicId, topicRevision, node, button, readable, writable,
    settings: () => ({ revision, cadence, available: !busy && !pending })
  });
  const collection = mountSavingsCollectionSettings({ node, button, field, onChange: change, host, signal, readable, topicId, topicRevision });
  root.append(settings, status, upcoming, form, nativeReminder.root, collection.root, reload, retry, list);

  function sync() {
    const dueOn = savedSavingsReviewDue(cadence);
    const events = entries.flatMap(entry => entry.value ? savingsReviewTiming(entry.value.data, today).timely.map(event => ({ ...event, entry })) : []);
    events.sort((left, right) => left.date.localeCompare(right.date));
    const updates = entries.reduce((count, entry) => count + (entry.replacements?.length ?? 0), 0);
    onStatus(dueOn && dueOn <= today, events.length, updates);
    settings.textContent = revision === undefined ? '' : dueOn
      ? `${dueOn <= today ? 'Review due' : 'Next review'} ${dueOn} · Every ${cadence.everyDays} days`
      : 'No periodic review scheduled.';
    const source = selected && watchedVersion(selected);
    const replacement = selectedReplacement(source);
    const alreadyWatched = source && entries.some(entry => identity(entry.source) === identity(source));
    const unmatchedUpdate = Boolean(selected?.data.refresh && !replacement && !alreadyWatched);
    watch.hidden = !selected || unmatchedUpdate;
    watch.textContent = replacement ? 'Watch this reviewed version instead' : 'Watch this attachment';
    watch.disabled = !canChange() || !source || alreadyWatched || unmatchedUpdate;
    watchNote.hidden = !unmatchedUpdate;
    watchNote.textContent = unmatchedUpdate ? 'This update is unavailable for the current watch. Refresh watched sources to check for matching updates.' : '';
    form.disabled = !canChange();
    pause.disabled = !cadence;
    done.disabled = !dueOn || dueOn > today;
    reload.disabled = !readable() || busy || Boolean(pending);
    retry.hidden = !pending;
    retry.disabled = !writable() || busy;
    nativeReminder.sync();
    collection.sync({ watched: alreadyWatched ? source : null, current: selected, saved: retailerCollection,
      zoneName: timeZone, writable: canChange(), revision: busy || pending ? undefined : revision });
    list.replaceChildren(...entries.map(entry => {
      const item = node('li');
      const remove = button('Stop watching', () => change({ action: 'unwatch', source: entry.source }));
      const sourceLabel = savingsRefreshLabel(entry.value?.locator.name ?? entry.source.recordId);
      remove.setAttribute('aria-label', `Stop watching ${sourceLabel}`);
      remove.disabled = !canChange();
      if (entry.value) {
        const view = button(`Review ${sourceLabel}`, () => onPreview(entry.value));
        item.append(view, remove);
      } else {
        item.append(node('span', `${entry.source.recordId} · Saved version unavailable`));
        item.append(remove);
      }
      for (const update of entry.replacements ?? []) {
        const observedOn = update.data.refresh?.observedOn;
        item.append(button(observedOn ? `Review update from ${observedOn} · ${savingsRefreshLabel(update.locator.name)}`
          : `Review available version of ${update.locator.name}`, () => onPreview(update)));
      }
      return item;
    }));
    timely.replaceChildren(...events.map(({ entry, date, name, target }) => {
      const item = node('li');
      const link = node('a', `${name} · ${date}`);
      link.href = knowledgeRecordUrl(pageUrl, entry.value.scope, entry.source.recordId);
      const compare = button('Open comparison', () => {
        if (readable() && !busy && !pending) onPreview(entry.value, { target, reviewOn: today });
      });
      compare.setAttribute('aria-label', `Open comparison for ${name}`);
      compare.disabled = busy || Boolean(pending);
      item.append(link, ' ', compare);
      return item;
    }));
    upcoming.hidden = !events.length;
  }

  async function restore(source, scope) {
    if (!sameKnowledgeScope(scope, source)) return { source };
    try {
      const originals = await reader.attachments(source.recordId, '.json');
      const exact = originals.find(file => file.sha256 === source.sha256);
      async function load(locator) {
        if (!locator) return undefined;
        try {
          const text = await readVerifiedKnowledgeText({ locator, readAttachment: reader.attachment, signal, maxBytes: maxSavingsComparisonBytes });
          return { locator, scope, data: parseSavingsComparisons(text) };
        } catch { return undefined; }
      }
      const suffix = `.${source.sha256}.savings-refresh.json`;
      const candidates = new Map(originals.filter(file => file.sha256 !== source.sha256 && file.name.toLowerCase().endsWith(suffix))
        .map(file => [file.sha256, file]));
      if (!exact && originals.length === 1) candidates.set(originals[0].sha256, originals[0]);
      const value = await load(exact);
      const replacements = [];
      for (const locator of candidates.values()) {
        const update = await load(locator);
        if (!update) continue;
        const refresh = update.data.refresh;
        const legacyReplacement = !refresh && !exact && originals.length === 1 && !locator.name.toLowerCase().endsWith('.savings-refresh.json');
        const matchingUpdate = refresh?.replacesSha256 === source.sha256 && refresh.observedOn <= today &&
          (!value?.data.refresh || refresh.observedOn >= value.data.refresh.observedOn);
        if (legacyReplacement || matchingUpdate) replacements.push(update);
      }
      replacements.sort((left, right) => (right.data.refresh?.observedOn ?? '').localeCompare(left.data.refresh?.observedOn ?? ''));
      return { source, value, replacements };
    } catch { return { source }; }
  }
  async function perform(attempt) {
    if (busy || !readable()) return;
    const run = ++generation;
    busy = true;
    status.textContent = attempt ? 'Saving Savings Review settings…' : 'Checking watched sources…';
    sync();
    try {
      if (attempt) {
        const receipt = result(await host.request('command-center.v1.finance-plan.savings-watch-save', attempt));
        if (!owned(run)) return;
        if (receipt.revision !== attempt.expectedRevision + 1) throw new Error('The review settings receipt could not be verified.');
        pending = undefined;
        revision = undefined;
      }
      const saved = result(await host.request('command-center.v1.finance-plan.savings-watch', { schemaVersion: 1, topicId }));
      if (!owned(run)) return;
      revision = saved.revision;
      cadence = saved.cadence;
      retailerCollection = saved.retailerCollection;
      timeZone = saved.timeZone;
      today = saved.today ?? localDay;
      first.value = cadence?.anchorOn ?? today;
      interval.value = String(cadence?.everyDays ?? 30);
      entries = saved.sources.map(source => ({ source }));
      if (entries.length) {
        const scope = await reader.scope().catch(() => null);
        if (!owned(run)) return;
        if (scope) {
          const restored = await Promise.all(saved.sources.map(source => restore(source, scope)));
          if (!owned(run)) return;
          const after = await reader.scope().catch(() => null);
          if (!owned(run)) return;
          if (sameKnowledgeScope(scope, after)) entries = restored;
        }
      }
      status.textContent = attempt ? 'Savings Review settings saved.' : '';
    } catch (error) {
      if (!owned(run)) return;
      if (['conflict', 'invalid-request', 'not-found', 'not-applied', 'unauthenticated', 'capability-unavailable'].includes(error.code)) {
        pending = undefined;
        if (error.code === 'conflict') revision = undefined;
      }
      status.textContent = host.redact(error.message || 'Savings Review settings are unavailable.');
    } finally {
      if (owned(run)) { busy = false; sync(); }
    }
  }
  function change(input) {
    if (!canChange()) return;
    pending = { schemaVersion: 1, topicId, expectedTopicRevision: topicRevision, expectedRevision: revision,
      logicalOperationId: crypto.randomUUID(), input };
    void perform(pending);
  }

  let wasReadable = readable();
  const unsubscribe = host.subscribe(() => {
    const active = readable();
    if (active !== wasReadable) {
      wasReadable = active;
      if (active) void perform();
      else {
        generation += 1;
        busy = false;
        revision = cadence = retailerCollection = timeZone = pending = selected = undefined;
        entries = [];
        status.textContent = 'Connect with read access to open watched sources.';
      }
    }
    sync();
  });
  signal.addEventListener('abort', unsubscribe, { once: true });
  sync();
  void perform();
  return { root, watch, watchNote,
    insuranceReviewRevision(value) {
      if (!readable() || busy || pending || !value) return undefined;
      const source = watchedVersion(value);
      return entries.some(entry => entry.value && identity(entry.source) === identity(source)) ? revision : undefined;
    },
    select(value) {
      selected = value;
      sync();
    }
  };
}

function mountNativeSavingsReminder({ host, signal, topicId, topicRevision, node, button, readable, writable, settings }) {
  const root = node('details');
  const description = node('p');
  const status = node('p');
  status.setAttribute('role', 'status');
  let state;
  let attempt;
  let busy = false;
  let generation = 0;
  const schedule = button('Schedule from saved cadence', () => change('set'));
  const pause = button('Pause native Reminder', () => change('pause'));
  const retry = button('Retry the same Reminder change', () => void load(attempt));
  const refresh = button('Check native Reminder', () => void load());
  root.append(node('summary', 'Native Savings Review Reminder'), description, schedule, pause, retry, refresh, status);
  function sync() {
    if (!readable()) {
      if (state || attempt || busy) generation += 1;
      state = attempt = undefined;
      busy = false;
      status.textContent = '';
    }
    const { revision, cadence, available } = settings();
    const active = state?.reminder;
    const dueOn = savedSavingsReviewDue(cadence);
    let next = '';
    if (active?.enabled && active.nextAt) next = new Intl.DateTimeFormat(undefined,
      { dateStyle: 'medium', timeStyle: 'short', timeZone: state.timeZone }).format(new Date(active.nextAt));
    const current = !state ? '' : active?.enabled
      ? `Scheduled every ${active.everyDays ?? 'unverified'} day(s). ${next ? `Next scheduled run ${next}.` : 'Next run is unavailable.'}`
      : active ? 'Native Reminder paused.' : 'No native Reminder scheduled.';
    description.textContent = [current, dueOn && state ? `Schedule every ${cadence.everyDays} × 24 hours, anchored at 9:00 am on ${dueOn} (${state.timeZone}).` : ''].filter(Boolean).join(' ');
    const canEdit = writable() && available && Number.isSafeInteger(revision) && state && !busy && !attempt;
    schedule.disabled = !canEdit || !dueOn;
    pause.disabled = !canEdit || active?.enabled !== true;
    retry.hidden = !attempt;
    retry.disabled = !writable() || busy;
    refresh.disabled = !readable() || busy || Boolean(attempt);
  }
  async function load(command) {
    if (!readable() || busy || (command && !writable())) return;
    const active = ++generation;
    const current = () => active === generation && readable();
    busy = true;
    status.textContent = command ? 'Saving native Reminder…' : 'Checking native Reminder…';
    sync();
    try {
      const response = command ? await host.request('command-center.v1.finance-plan.savings-reminder-save', command)
        : await host.request('command-center.v1.finance-plan.savings-reminder', { schemaVersion: 1, topicId });
      if (!current()) return;
      state = result(response);
      attempt = undefined;
      status.textContent = command ? 'Native Reminder saved.' : '';
    } catch (error) {
      if (!current()) return;
      if (!command) state = undefined;
      if (['conflict', 'invalid-request', 'not-applied', 'unauthenticated', 'capability-unavailable', 'intent-mismatch'].includes(error.code)) {
        state = attempt = undefined;
      }
      status.textContent = host.redact(error.message || 'The native Reminder could not be verified.');
    } finally {
      if (current()) { busy = false; sync(); }
    }
  }
  function change(action) {
    if (!writable() || !state || busy || attempt) return;
    attempt = { schemaVersion: 1, topicId, expectedTopicRevision: topicRevision, expectedRevision: settings().revision,
      logicalOperationId: crypto.randomUUID(), input: { action, timeZone: state.timeZone, expectedConfigRevision: state.reminder?.configRevision ?? null } };
    void load(attempt);
  }
  root.addEventListener('toggle', () => { if (root.open && !state && !attempt) void load(); }, { signal });
  return { root, sync };
}
