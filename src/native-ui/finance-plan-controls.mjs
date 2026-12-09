const major = cents => (cents / 100).toFixed(2);

function fromPlan(plan) {
  const { goal, commitments } = plan;
  return {
    goal: goal ? [goal.name, major(goal.targetCents), major(goal.savedCents), major(goal.monthlyCents)] : ['', '', '', ''],
    linkedBills: plan.linkedBills ?? [],
    cash: { start: plan.start, available: major(plan.availableCents), monthly: major(plan.monthlyCents),
      bills: commitments.map(item => ({ name: item.name, cost: major(item.cents),
        ceiling: item.upperCents === null ? '' : major(item.upperCents), date: item.dueOn ?? '', annual: item.annual })) }
  };
}

function toPlan(draft) {
  const cents = value => {
    const scaled = Number(value) * 100;
    const amount = Math.round(scaled);
    if (!value.trim() || !Number.isSafeInteger(amount) ||
        Math.abs(scaled - amount) > Number.EPSILON * Math.max(1, Math.abs(scaled)) * 2) {
      throw new Error('Review the opening balance, monthly amounts and commitments before saving.');
    }
    return amount;
  };
  const [name, target, saved, monthly] = draft.goal;
  if (!draft.cash.start) throw new Error('Enter the projection start date before saving.');
  return {
    start: draft.cash.start, availableCents: cents(draft.cash.available), monthlyCents: cents(draft.cash.monthly),
    goal: draft.goal.some(Boolean) ? { name, targetCents: cents(target), savedCents: cents(saved), monthlyCents: cents(monthly) } : null,
    ...(draft.linkedBills?.length ? { linkedBills: draft.linkedBills } : {}),
    commitments: draft.cash.bills.map(item => ({ name: item.name, cents: cents(item.cost),
      upperCents: item.ceiling ? cents(item.ceiling) : null, dueOn: item.date || null, annual: item.annual }))
  };
}

/** Read the saved plan and confirm only explicit saves of the current expected assumptions. */
export function mountFinancePlanControls(doc, { host, signal, topicId, topicRevision, draft, capture, apply, remember }) {
  const area = doc.createElement('div');
  area.className = 'cc-finance-plan-actions';
  const status = doc.createElement('p');
  status.setAttribute('role', 'status');
  const save = doc.createElement('button');
  save.type = 'button';
  const reload = doc.createElement('button');
  reload.type = 'button';
  reload.textContent = 'Reload saved Cash Plan';
  area.append(status, save, reload);
  let busy = false;
  let generation = 0;
  let edits = 0;
  let dirty = draft?.dirty ?? false;
  let base = draft?.baseRevision ?? null;
  let current = null;
  let pending;
  const readable = () => !signal.aborted && host.connection.connected && host.connection.canRead;
  let hasReadAccess = readable();
  const writable = () => readable() && host.connection.canWrite && Number.isSafeInteger(topicRevision);
  const own = run => readable() && run === generation;
  const say = text => { status.textContent = text; };
  function sync() {
    save.textContent = pending ? 'Retry saving Cash Plan' : 'Save Cash Plan';
    save.disabled = busy || !writable() || (!pending && (!dirty || base === null || current !== base));
    reload.disabled = busy || !readable();
  }

  function rememberCurrent() { remember({ ...capture(), baseRevision: base, dirty }); }

  async function load(initial = false) {
    if (busy || !readable()) return;
    const run = ++generation;
    const previousEdits = edits;
    busy = true;
    say('Checking for a saved Cash Plan…');
    sync();
    try {
      const response = await host.request('command-center.v1.finance-plan.get', { schemaVersion: 1, topicId });
      if (!own(run)) return;
      const { saved } = response.result ?? response;
      current = saved?.revision ?? 0;
      // A completed read is authoritative. Reload only replaces edits that
      // existed when it was requested. New changes stay with their original base.
      if (previousEdits === edits && (!initial || !dirty)) {
        if (saved) apply(fromPlan(saved.plan));
        else if (!initial) apply({ goal: ['', '', '', ''], cash: { bills: [] } });
        base = current;
        dirty = false;
        pending = undefined;
      } else if (base === null && current === 0) {
        base = 0;
      }
      rememberCurrent();
      say(base === current ? (dirty ? 'Cash Plan has unsaved changes.' : saved ? 'Saved Cash Plan loaded.' : 'No Cash Plan saved yet.')
        : 'The saved Cash Plan changed. Reload it before saving.');
    } catch (error) {
      if (own(run)) say(host.redact(error.message || 'The saved Cash Plan is unavailable.'));
    } finally {
      if (own(run)) { busy = false; sync(); }
    }
  }

  async function submit() {
    if (save.disabled) return;
    if (!pending) {
      try {
        pending = { edits, params: { schemaVersion: 1, topicId, expectedTopicRevision: topicRevision, expectedRevision: base,
          logicalOperationId: crypto.randomUUID(), input: toPlan(capture()) } };
      } catch (error) { say(error.message); return; }
    }
    const attempt = pending;
    const run = ++generation;
    busy = true;
    say('Saving Cash Plan…');
    sync();
    try {
      const response = await host.request('command-center.v1.finance-plan.save', attempt.params);
      if (!own(run)) return;
      const receipt = response.result ?? response;
      if (receipt.revision !== attempt.params.expectedRevision + 1) throw new Error('The Cash Plan receipt could not be verified.');
      base = current = receipt.revision;
      dirty = edits !== attempt.edits;
      pending = undefined;
      rememberCurrent();
      say(dirty ? 'Cash Plan saved. New edits are still unsaved.' : 'Cash Plan saved.');
    } catch (error) {
      if (!own(run)) return;
      if (['conflict', 'invalid-request', 'not-found', 'not-applied', 'unauthenticated', 'capability-unavailable'].includes(error.code)) {
        // The exact command was rejected before commit.
        if (error.code === 'conflict') current = null;
        pending = undefined;
      }
      say(host.redact(error.message || 'The Cash Plan save result is unavailable.'));
    } finally {
      if (own(run)) { busy = false; sync(); }
    }
  }

  save.addEventListener('click', () => void submit(), { signal });
  reload.addEventListener('click', () => void load(), { signal });
  sync();
  void load(true);
  return {
    area,
    edited() {
      edits += 1;
      dirty = true;
      if (readable()) rememberCurrent();
      if (!busy && !pending && current === base) say('Cash Plan has unsaved changes.');
      sync();
    },
    connectionChanged() {
      const connected = readable();
      const changed = hasReadAccess !== connected;
      hasReadAccess = connected;
      if (changed && !connected) {
        generation += 1;
        busy = dirty = false;
        base = current = null;
        pending = undefined;
        say('Connect with read access to open the saved Cash Plan.');
        sync();
      } else if (changed && connected) {
        void load(true);
      } else sync();
    }
  };
}
