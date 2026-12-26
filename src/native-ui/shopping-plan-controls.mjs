import { readTopicPages } from './topic-source-navigation.mjs';
import { formatFinanceMoney as money } from './finance-dashboard.mjs';

const unwrap = response => response.result ?? response;

export function mountShoppingPlanControls(doc, { host, signal, topicId, topicName, topicRevision, today, selectedPlan }) {
  const node = (tag, content) => {
    const element = doc.createElement(tag);
    if (content !== undefined) element.textContent = content;
    return element;
  };
  const field = (text, input) => {
    const label = node('label', text);
    label.append(input);
    return label;
  };
  const button = (text, run) => {
    const control = node('button', text);
    control.type = 'button';
    control.addEventListener('click', run, { signal });
    return control;
  };
  const option = (value, text) => {
    const element = node('option', text);
    element.value = value;
    return element;
  };
  const area = node('section');
  const status = node('p');
  status.setAttribute('role', 'status');
  const ready = node('p');
  const name = node('input');
  name.value = 'Groceries';
  name.maxLength = 120;
  const allowance = node('input');
  allowance.type = 'number';
  allowance.min = '0';
  allowance.step = '0.01';
  const allowanceField = field('Allowance for unpriced groceries (AUD)', allowance);
  const saved = node('details');
  const summary = node('summary', 'Saved shopping plans');
  const choice = node('select');
  const planContent = node('div');
  const destinations = node('select');
  const date = node('input');
  date.type = 'date';
  date.max = today;
  const amount = node('input');
  amount.type = 'number';
  amount.min = '0';
  amount.step = '0.01';
  const reason = node('input');
  reason.maxLength = 500;
  const linked = node('p');
  const origin = node('p');
  const items = node('ul');
  const actual = node('p');
  const settlement = node('fieldset');
  const linking = node('fieldset');
  let draft;
  let plans = [];
  let chosen;
  let pending;
  let loaded = false;
  let busy = false;
  let generation = 0;
  const readable = () => !signal.aborted && host.connection.connected && host.connection.canRead;
  const writable = () => readable() && host.connection.canWrite && loaded && !busy && !pending;
  let wasReadable = readable();
  let topics = new Map([[topicId, { topicId, name: topicName, revision: topicRevision }]]);
  const current = id => readable() && generation === id;

  const confirm = button('Confirm shopping plan', () => {
    if (!draft || !name.reportValidity() || !allowanceField.hidden && !allowance.reportValidity()) return;
    submit(0, { action: 'confirm', name: name.value, ...draft,
      allowanceCents: allowanceField.hidden ? null : Math.round(allowance.valueAsNumber * 100) });
  });
  const link = button('Link shopping plan to Finances', () => {
    const target = topics.get(destinations.value);
    if (chosen && target) submit(chosen.revision, { action: 'link', id: chosen.id, financeTopicId: target.topicId, financeRevision: target.revision });
  });
  const record = button('Save actual spend', () => {
    if (!chosen || !date.reportValidity() || !amount.reportValidity() || !reason.reportValidity()) return;
    submit(chosen.revision, { action: 'record-actual', id: chosen.id, paidOn: date.value,
      cents: Math.round(amount.valueAsNumber * 100), reason: reason.value });
  });
  const withdraw = button('Withdraw shopping plan', () => {
    if (chosen) submit(chosen.revision, { action: 'withdraw', id: chosen.id });
  });
  const refresh = button('Reload saved shopping plans', () => void run());
  const retry = button('Retry shopping plan save', () => void run(pending));
  const finance = button('Open linked Finances', () => {
    if (readable() && chosen?.financeTopicId) host.navigation.openPage({ id: 'finances', params: { topicId: chosen.financeTopicId } });
  });
  name.required = date.required = amount.required = reason.required = true;
  linking.append(node('legend', 'Include this shop in the forecast'),
    node('p', 'Link this as a separate commitment if the shop is outside your regular costs.'),
    field('Finances Topic', destinations), link);
  settlement.append(node('legend', 'Record actual spend'), field('Date paid', date), field('Actual spend (AUD)', amount),
    field('Reason or receipt reference', reason), record);
  planContent.append(origin, items, linked, finance, linking, actual, settlement, withdraw);
  saved.append(summary, field('Shopping plan to review', choice), planContent);
  area.append(node('h3', 'Shopping plan'), ready, field('Shopping plan name', name), allowanceField, confirm, status, refresh, retry, saved);

  function sync() {
    const permitted = writable();
    allowanceField.hidden = !draft?.lines.some(line => line.cents === null);
    allowance.required = !allowanceField.hidden;
    confirm.disabled = !permitted || !draft || !allowanceField.hidden && !allowance.validity.valid;
    choice.disabled = !loaded || busy || Boolean(pending);
    linking.disabled = settlement.disabled = !permitted;
    link.disabled = !destinations.value;
    withdraw.disabled = !permitted;
    refresh.disabled = !readable() || busy || Boolean(pending);
    retry.hidden = !pending;
    retry.disabled = !readable() || !host.connection.canWrite || busy;
  }
  function show(id) {
    choice.replaceChildren(option('', 'Choose a saved plan'), ...plans.map(plan =>
      option(plan.id, `${plan.name} · ${plan.shopOn}${plan.status === 'confirmed' ? '' : ` · ${plan.status}`}`)));
    choice.value = id ?? '';
    chosen = plans.find(plan => plan.id === choice.value);
    planContent.hidden = !chosen;
    summary.textContent = `Saved shopping plans (${plans.length})`;
    if (!chosen) { sync(); return; }
    const target = topics.get(chosen.financeTopicId);
    origin.textContent = `${chosen.name} · Estimated ${money(chosen.estimateCents)} on ${chosen.shopOn}`;
    items.replaceChildren(...chosen.lines.map(line => node('li', line.packs === null ? `${line.name} · Price or quantity unverified`
      : `${line.name} · ${line.packs} ${line.packs === 1 ? 'pack' : 'packs'} · ${money(line.cents)}`)));
    if (chosen.allowanceCents !== null) items.append(node('li', `Allowance for unpriced groceries · ${money(chosen.allowanceCents)}`));
    linked.textContent = chosen.financeTopicId ? `Linked to Finances${target ? ` · ${target.name}` : ''}` : '';
    destinations.replaceChildren(option('', 'Choose a Finances Topic'), ...[...topics.values()].map(topic => option(topic.topicId, topic.name)));
    date.value = chosen.actual?.paidOn ?? today;
    amount.value = chosen.actual ? (chosen.actual.cents / 100).toFixed(2) : '';
    reason.value = chosen.actual?.reason ?? '';
    actual.textContent = chosen.actual ? `Actual spend ${money(chosen.actual.cents)} on ${chosen.actual.paidOn} · ${chosen.actual.reason}` : '';
    const withdrawn = chosen.status === 'withdrawn';
    finance.hidden = withdrawn || !target;
    linking.hidden = withdrawn || Boolean(chosen.financeTopicId);
    settlement.hidden = withdrawn;
    withdraw.hidden = withdrawn || Boolean(chosen.actual);
    sync();
  }
  function submit(expectedRevision, input) {
    if (!writable()) return;
    pending = { schemaVersion: 1, topicId, expectedRevision, expectedTopicRevision: topicRevision, logicalOperationId: crypto.randomUUID(), input };
    void run(pending);
  }
  async function run(attempt) {
    if (!readable() || busy) return;
    const runId = ++generation;
    busy = true;
    let selection = chosen?.id ?? selectedPlan;
    sync();
    try {
      if (attempt) {
        const receipt = unwrap(await host.request('command-center.v1.finance-plan.shopping-plan-save', attempt));
        if (!current(runId)) return;
        if (receipt.revision !== attempt.expectedRevision + 1 || typeof receipt.id !== 'string') throw new Error('The shopping plan receipt could not be verified.');
        selection = receipt.id;
        pending = undefined;
        loaded = false;
      }
      const { plans: rows } = unwrap(await host.request('command-center.v1.finance-plan.shopping-plans', { schemaVersion: 1, topicId }));
      if (!current(runId)) return;
      plans = rows.filter(plan => plan.kitchenTopicId === topicId);
      if (plans.length) {
        const listed = await readTopicPages(host, () => current(runId)).then(unwrap).catch(() => null);
        if (!current(runId)) return;
        topics = new Map([[topicId, { topicId, revision: topicRevision, name: topicName }]]);
        for (const topic of Object.values(listed?.activeGroups ?? {}).flat()) {
          if (Number.isSafeInteger(topic.revision)) topics.set(topic.topicId, topic);
        }
      }
      loaded = true;
      status.textContent = attempt ? 'Shopping plan saved.' : '';
      show(selection);
      if (attempt || chosen?.id === selectedPlan && chosen) saved.open = true;
    } catch (error) {
      if (!current(runId)) return;
      if (['conflict', 'invalid-request', 'not-applied', 'not-found', 'unauthenticated', 'capability-unavailable'].includes(error.code)) {
        pending = undefined;
        if (error.code === 'conflict') loaded = false;
      }
      status.textContent = host.redact(error.message || 'Saved shopping plans are unavailable.');
    } finally {
      if (current(runId)) { busy = false; sync(); }
    }
  }
  choice.addEventListener('change', () => show(choice.value), { signal });
  allowance.addEventListener('input', sync, { signal });
  destinations.addEventListener('change', sync, { signal });
  const unsubscribe = host.subscribe(() => {
    const active = readable();
    if (active !== wasReadable) {
      wasReadable = active;
      if (active) void run();
      else {
        generation += 1;
        loaded = busy = false;
        draft = pending = undefined;
        plans = [];
        show();
        origin.replaceChildren();
        items.replaceChildren();
        linked.replaceChildren();
        actual.replaceChildren();
        destinations.replaceChildren();
        name.value = 'Groceries';
        date.value = amount.value = reason.value = allowance.value = '';
        status.textContent = 'Connect with read access to open saved shopping plans.';
      }
    }
    sync();
  });
  signal.addEventListener('abort', unsubscribe, { once: true });
  show();
  void run();
  return { area, update(shopOn, list) {
    const lines = list?.items.filter(item => item.missing !== 0).map(item =>
      ({ name: item.name, packs: item.offer?.packs ?? null, cents: item.offer?.total ?? null }));
    const next = shopOn && lines?.length ? { shopOn, lines } : undefined;
    if (JSON.stringify(draft) !== JSON.stringify(next)) allowance.value = '';
    draft = next;
    ready.textContent = draft ? (list.complete ? `Ready to confirm the ${money(list.knownCents)} estimate for ${shopOn}.`
      : `Priced groceries total ${money(list.knownCents)}. Enter an allowance to include the unpriced items.`) : '';
    sync();
  } };
}
