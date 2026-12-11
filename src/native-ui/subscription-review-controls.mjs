import { sameKnowledgeScope } from './topic-knowledge.mjs';
import { formatFinanceMoney as money } from './finance-dashboard.mjs';
import { projectSubscriptionReviews, sameSubscriptionBasis } from './subscription-review.mjs';

const choices = {
  keep: 'Keep',
  revisit: 'Revisit',
  act: 'Plan to cancel',
  cancelled: 'Confirm cancellation'
};
const localDate = () => {
  const now = new Date();
  return new Date(now.getTime() - now.getTimezoneOffset() * 60_000).toISOString().slice(0, 10);
};

export function mountSubscriptionReview(doc, { host, signal, topicId, topicRevision, project, openSource, openSavedSource, clearReviewSource }) {
  const node = (tag, text) => {
    const result = doc.createElement(tag);
    if (text !== undefined) result.textContent = text;
    return result;
  };
  const field = (text, control) => {
    const label = node('label', text);
    label.append(control);
    return label;
  };
  const button = (text, action) => {
    const control = node('button', text);
    control.type = 'button';
    control.addEventListener('click', action, { signal });
    return control;
  };
  const area = node('details');
  area.className = 'cc-subscription-review';
  const summary = node('summary', 'Saved subscription reviews');
  const picker = node('select');
  const choice = node('select');
  for (const [value, label] of Object.entries(choices)) {
    const option = node('option', label);
    option.value = value;
    choice.append(option);
  }
  const date = node('input');
  date.type = 'date';
  const dateCaption = node('span');
  const dateLabel = field('', date);
  dateLabel.prepend(dateCaption);
  const included = node('input');
  included.type = 'checkbox';
  const includedLabel = field('This old charge is still in my monthly cash assumptions', included);
  const editor = node('div');
  const context = node('div');
  const status = node('p');
  status.setAttribute('role', 'status');
  const save = button('Save review', () => void submit());
  const reload = button('Reload saved subscription reviews', () => void load());
  editor.append(context, field('Review decision', choice), dateLabel, includedLabel, save);
  area.append(summary, field('Subscription to review', picker), editor, reload, status);

  let opportunities = [];
  let latestDebits = new Map();
  let reviews = new Map();
  let states = new Map();
  let pending;
  let generation = 0;
  let ready = false;
  let busy = false;
  let connectionEpoch = 0;
  const observations = new Map();
  const readable = () => !signal.aborted && host.connection.connected && host.connection.canRead;
  let wasReadable = readable();
  let statementScope;
  const selected = () => ({ candidate: opportunities.find(item => item.id === picker.value), saved: reviews.get(picker.value) });
  const canWrite = () => readable() && host.connection.canWrite && ready && !busy;

  function say(message) { status.textContent = message; status.hidden = message === ''; }
  function exactEvidence(posting) {
    const source = posting?.sourceReference;
    return source?.export?.id && source.export.sha256 && Number.isSafeInteger(source.record) ? {
      recordId: source.export.id, sha256: source.export.sha256, row: source.record
    } : null;
  }
  const evidenceFor = candidate => exactEvidence(candidate?.evidence?.at(-1));
  function canConfirm(candidate, saved) {
    if (saved && states.get(saved.id)?.kind === 'amount-changed') return false;
    if (candidate) return !candidate.blocked && Boolean(evidenceFor(candidate));
    return saved?.choice === 'cancelled' && states.get(saved.id)?.kind !== 'continued-charge';
  }
  function refreshEditor(reset) {
    const { candidate, saved } = selected();
    const item = candidate ?? saved;
    const state = item && states.get(item.id);
    editor.hidden = !item;
    for (const option of choice.options) if (option.value === 'cancelled') option.disabled = !canConfirm(candidate, saved);
    if (reset) {
      choice.value = state?.kind === 'continued-charge' ? 'revisit' : saved?.choice ?? 'keep';
      if (choice.value === 'cancelled' && !canConfirm(candidate, saved)) choice.value = 'revisit';
      date.value = choice.value === 'revisit' ? saved?.revisitOn ?? '' : saved?.effectiveOn ?? candidate?.nextAvoidableOn ?? '';
      included.checked = saved?.includedInMonthlyCash ?? false;
    }
    const isCancelled = choice.value === 'cancelled';
    dateLabel.hidden = choice.value !== 'revisit' && !isCancelled;
    dateCaption.textContent = isCancelled ? 'First charge avoided' : 'Revisit on';
    includedLabel.hidden = !isCancelled;
    const locked = busy || Boolean(pending) || !canWrite();
    picker.disabled = !readable() || busy || Boolean(pending);
    for (const input of [choice, date, included]) input.disabled = locked;
    save.disabled = !item || !canWrite() || observations.get(item?.id)?.inFlight || (!pending && isCancelled && !canConfirm(candidate, saved));
    save.textContent = pending ? 'Retry saving review' : 'Save review';
    reload.disabled = busy || !readable();
    context.replaceChildren();
    if (!item) return;
    context.append(node('p', `${item.name} · ${money(item.cents)} per ${item.annual ? 'year' : 'month'}`));
    if (saved) {
      const note = saved.choice === 'cancelled' ? `Cancellation confirmed from ${saved.effectiveOn}.` :
        saved.choice === 'revisit' ? `Revisit on ${saved.revisitOn}.` : `Saved decision · ${choices[saved.choice]}.`;
      context.append(node('p', note));
    }
    if (state?.kind === 'terms-changed') context.append(node('p', 'The amount, cadence or source ambiguity changed. Review the current charges.'));
    if (state?.kind === 'amount-changed') {
      const { debit } = state;
      context.append(node('p', 'Latest matching charge was ' + money(debit.cents) + ' on ' + debit.date + '. The recurring amount needs more evidence.'));
      const [accountId] = JSON.parse(item.id);
      context.append(button('Open changed charge source', () => openSource(debit.sourceReference, {
        review: { accountId, name: item.name },
        stillSelected: () => picker.value === item.id && states.get(item.id)?.debit === debit
      })));
    }
    if (state?.kind === 'continued-charge') {
      const { debit } = state;
      context.append(node('p', `A charge of ${money(debit.cents)} posted on ${debit.date} after the recorded cancellation. The expected plan excludes the savings while you review.`));
      const [accountId] = JSON.parse(item.id);
      const review = { accountId, name: item.name };
      if (debit.sourceReference) {
        context.append(button('Open later charge source', () => openSource(debit.sourceReference, {
          review, stillSelected: () => picker.value === item.id
        })));
      } else if (debit.evidence) context.append(button('Open later charge source', () => void openRecordedSource(item.id, debit.evidence, debit.scope, review)));
    }
    if (isCancelled) context.append(node('p', 'Confirm only after the provider has stopped the recurring charge.'));
    const source = candidate?.evidence?.at(-1)?.sourceReference;
    if (source) context.append(button('Open latest charge source', () => openSource(source)));
    else if (saved) context.append(button('Open reviewed charge source', () => void openRecordedSource(item.id, saved.evidence)));
  }

  async function openRecordedSource(id, evidence, scope, review) {
    const epoch = connectionEpoch;
    const stillSelected = () => readable() && connectionEpoch === epoch && picker.value === id;
    try { await openSavedSource(evidence, stillSelected, scope, review); }
    catch (error) {
      if (stillSelected()) say(host.redact(error.message || 'The saved charge evidence is unavailable.'));
    }
  }

  function update(reset = false, retryObservations = false) {
    const result = projectSubscriptionReviews({ reviews: [...reviews.values()], opportunities, latestDebits, today: localDate() });
    states = result.states;
    const previous = picker.value;
    const options = new Map(opportunities.map(item => [item.id, item.name]));
    for (const item of reviews.values()) if (!options.has(item.id)) options.set(item.id, item.name);
    const initial = node('option', options.size ? 'Select a subscription' : 'Add a statement to find subscriptions');
    initial.value = '';
    picker.replaceChildren(initial);
    for (const [id, name] of options) {
      const label = states.get(id) ? `${name} · needs review` : name;
      const option = node('option', label);
      option.value = id;
      picker.append(option);
    }
    if (options.has(previous)) picker.value = previous;
    else if (previous) clearReviewSource();
    if (states.size) area.open = true;
    summary.textContent = states.size
      ? `Saved subscription reviews (${states.size} ${states.size === 1 ? 'needs review' : 'need review'})`
      : 'Saved subscription reviews';
    refreshEditor(reset);
    project(result);
    void recordLaterCharges(retryObservations);
  }

  async function recordLaterCharges(retry) {
    if (!canWrite() || pending) return;
    const epoch = connectionEpoch;
    for (const review of reviews.values()) {
      const debit = latestDebits.get(review.id);
      const evidence = exactEvidence(debit);
      if (review.choice !== 'cancelled' || !evidence || debit.date < review.effectiveOn ||
          (review.laterCharge && debit.date <= review.laterCharge.date)) continue;
      const input = { id: review.id, date: debit.date, cents: debit.cents, evidence, ...(statementScope ? { scope: statementScope } : {}) };
      const key = JSON.stringify([review.revision, input]);
      const existing = observations.get(review.id);
      if (existing?.inFlight || (existing?.key === key && !retry)) continue;
      const attempt = existing?.key === key ? existing : { key, params: {
        schemaVersion: 1, topicId, expectedTopicRevision: topicRevision, expectedRevision: review.revision,
        logicalOperationId: crypto.randomUUID(), input
      } };
      observations.set(review.id, attempt);
      attempt.inFlight = true;
      refreshEditor(false);
      try {
        const response = await host.request('command-center.v1.finance-plan.subscription-observe', attempt.params);
        if (epoch !== connectionEpoch || !readable()) return;
        const { revision, updatedAt } = response.result ?? response;
        if (revision !== review.revision + 1) throw new Error('The later charge receipt could not be verified.');
        if (reviews.get(review.id)?.revision === review.revision) {
          reviews.set(review.id, { ...review, revision, updatedAt, laterCharge: { date: input.date, cents: input.cents, evidence, ...(input.scope ? { scope: input.scope } : {}) } });
        }
        observations.delete(review.id);
        say('Later charge recorded for review.');
      } catch (error) {
        if (epoch !== connectionEpoch || !readable()) return;
        const message = host.redact(error.message || 'The later charge is visible here. Reload saved reviews to retry recording it.');
        say(error.code === 'not-applied' ? message + ' This temporary pause applies in the current Finances view. Review the charge and update the saved decision if it belongs to this subscription.' : message);
        if (['conflict', 'not-applied', 'invalid-request', 'not-found', 'unauthenticated', 'capability-unavailable'].includes(error.code)) {
          // A rejection has no receipt. Suppress retries until a fresh read
          // has established the current review version.
          attempt.rejected = true;
        }
      } finally {
        if (epoch === connectionEpoch && readable()) {
          attempt.inFlight = false;
          if (canWrite()) update(false);
        }
      }
    }
  }

  async function load() {
    if (busy || !readable()) return;
    const run = ++generation;
    const active = () => run === generation && readable();
    busy = true;
    say('Checking saved subscription reviews…');
    refreshEditor(false);
    try {
      const response = await host.request('command-center.v1.finance-plan.subscription-reviews', { schemaVersion: 1, topicId });
      if (!active()) return;
      const next = (response.result ?? response).reviews;
      reviews = new Map(next.map(review => [review.id, review]));
      pending = undefined;
      for (const [id, attempt] of observations) if (attempt.rejected && !attempt.inFlight) observations.delete(id);
      ready = true;
      say('');
    } catch (error) {
      if (active()) say(host.redact(error.message || 'Saved subscription reviews are unavailable.'));
    } finally {
      if (active()) { busy = false; update(true, true); }
    }
  }

  function capture() {
    const { candidate, saved } = selected();
    const basis = candidate && evidenceFor(candidate) ? {
      id: candidate.id, name: candidate.name, cents: candidate.cents, annual: Boolean(candidate.annual),
      monthEnd: Boolean(candidate.monthEnd), ambiguous: Boolean(candidate.blocked), lastSeen: candidate.lastSeen,
      evidence: evidenceFor(candidate)
    } : saved && Object.fromEntries(Object.entries(saved).filter(([key]) =>
      ['id', 'name', 'cents', 'annual', 'monthEnd', 'ambiguous', 'lastSeen', 'evidence'].includes(key)));
    if (!basis) throw new Error('Select a current statement charge before saving a review.');
    const action = choice.value;
    if (action === 'revisit' && !date.value) throw new Error('Choose a date to revisit this subscription.');
    if (action === 'cancelled' && (!date.value || date.value <= basis.lastSeen || !canConfirm(candidate, saved) ||
        latestDebits.get(basis.id)?.date >= date.value)) {
      throw new Error('Choose a first avoided charge after the latest observed debit.');
    }
    return { schemaVersion: 1, topicId, expectedTopicRevision: topicRevision, expectedRevision: saved?.revision ?? 0,
      logicalOperationId: crypto.randomUUID(),
      input: { ...basis, choice: action, revisitOn: action === 'revisit' ? date.value : null,
        effectiveOn: action === 'cancelled' ? date.value : null, includedInMonthlyCash: action === 'cancelled' && included.checked } };
  }

  async function submit() {
    if (save.disabled) return;
    try { pending ??= capture(); }
    catch (error) { say(error.message); return; }
    const attempt = pending;
    const run = ++generation;
    const active = () => run === generation && readable();
    busy = true;
    say('Saving subscription review…');
    refreshEditor(false);
    try {
      const response = await host.request('command-center.v1.finance-plan.subscription-save', attempt);
      if (!active()) return;
      const { revision, updatedAt } = response.result ?? response;
      if (revision !== attempt.expectedRevision + 1) throw new Error('The subscription review receipt could not be verified.');
      reviews.set(attempt.input.id, { ...attempt.input, revision, updatedAt });
      pending = undefined;
      say('Subscription review saved.');
    } catch (error) {
      if (active()) {
        if (['conflict', 'not-applied', 'invalid-request', 'not-found', 'unauthenticated', 'capability-unavailable'].includes(error.code)) {
          pending = undefined;
          if (error.code === 'conflict') ready = false;
        }
        say(host.redact(error.message || 'The subscription review save result is unavailable.'));
      }
    } finally {
      if (active()) { busy = false; update(!pending); }
    }
  }

  picker.addEventListener('change', () => {
    clearReviewSource();
    refreshEditor(true);
  }, { signal });
  choice.addEventListener('change', () => {
    const { candidate, saved } = selected();
    date.value = choice.value === 'revisit' ? saved?.revisitOn ?? '' : saved?.effectiveOn ?? candidate?.nextAvoidableOn ?? '';
    refreshEditor(false);
  }, { signal });
  update(true);
  void load();
  return {
    area,
    setStatement(spending, scope, sourceUnavailable = false) {
      if (sourceUnavailable) latestDebits.clear();
      if (scope) {
        if (statementScope && !sameKnowledgeScope(statementScope, scope)) latestDebits.clear();
        statementScope = scope;
      }
      opportunities = spending?.recurring ?? [];
      // Keep contrary evidence for this active view after the operator removes
      // an export. Only offer links present in the current statement view.
      for (const debit of latestDebits.values()) delete debit.sourceReference;
      for (const [id, debit] of spending?.latestDebits ?? []) {
        if (!latestDebits.has(id) || latestDebits.get(id).date <= debit.date) latestDebits.set(id, { ...debit });
      }
      update(false);
    },
    connectionChanged() {
      const active = readable();
      if (active !== wasReadable) {
        wasReadable = active;
        if (active) void load();
        else {
          connectionEpoch += 1;
          generation += 1;
          ready = busy = false;
          pending = undefined;
          reviews.clear();
          observations.clear();
          latestDebits.clear();
          opportunities = [];
          say('Connect with read access to open saved subscription reviews.');
          update(true);
        }
      } else refreshEditor(false);
    }
  };
}
