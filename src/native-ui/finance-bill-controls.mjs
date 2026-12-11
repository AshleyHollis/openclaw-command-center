import { formatFinanceMoney as money } from './finance-dashboard.mjs';
import { validatedOutlookWebLink } from './outlook-web-link.mjs';

const reasons = {
  closed: 'The bill is settled or closed.',
  review: 'The payment status needs review.',
  'missing-evidence': 'Current bill evidence is unavailable.',
  'missing-terms': 'An AUD amount and due date are required.'
};

function sameBill(link, bill) {
  return bill && bill.revision === link.revision && bill.dueOn === link.dueOn;
}

export function mountFinanceBillControls(doc, { host, signal, topicId, draft, onChange, project }) {
  const node = (tag, text) => {
    const element = doc.createElement(tag);
    if (text !== undefined) element.textContent = text;
    return element;
  };
  const button = (text, action) => {
    const control = node('button', text);
    control.type = 'button';
    control.addEventListener('click', action, { signal });
    return control;
  };
  const area = node('details');
  area.className = 'cc-finance-bills';
  const summary = node('summary', 'Bills from Attention');
  const instructions = node('p', 'Include a bill only if it is outside regular costs and any commitment already entered.');
  const status = node('p');
  status.setAttribute('role', 'status');
  const picker = node('select');
  const label = node('label', 'Bill from an active Topic');
  label.append(picker);
  const selectedList = node('div');
  const evidence = node('div');
  const details = node('p');
  const selected = new Map((draft?.linkedBills ?? []).map(item => [item.id, item]));
  let catalog = new Map();
  let previewId;
  let generation = 0;
  let evidenceGeneration = 0;
  let loading = false;
  let loaded = false;
  const readable = () => host.connection.connected && host.connection.canRead && !signal.aborted;
  const currentBill = () => catalog.get(picker.value);
  const refreshButton = button('Refresh bills', () => void refresh());
  const compare = button('Compare this bill', () => {
    const bill = currentBill();
    if (!readable() || !bill || bill.status !== 'available') return;
    previewId = bill.id;
    render();
  });
  const clearPreview = button('Clear bill comparison', () => { previewId = undefined; render(); });
  const include = button('Include as an extra bill', () => {
    const bill = currentBill();
    if (!readable() || !bill || bill.status !== 'available') return;
    selected.set(bill.id, { id: bill.id, revision: bill.revision, dueOn: bill.dueOn });
    if (previewId === bill.id) previewId = undefined;
    render();
    onChange();
  });
  const review = button('Review bill evidence', () => void openEvidence());
  area.append(summary, instructions, refreshButton, status, label, details, compare, clearPreview, include, review, evidence, selectedList);

  function render() {
    const bill = currentBill();
    const available = readable() && bill?.status === 'available';
    const linked = selected.get(bill?.id);
    refreshButton.disabled = !readable() || loading;
    compare.disabled = !available || sameBill(linked ?? {}, bill);
    compare.hidden = !available;
    clearPreview.hidden = !previewId;
    include.disabled = !available || (selected.size >= 100 && !linked) || sameBill(linked ?? {}, bill);
    include.hidden = !available;
    include.textContent = linked ? 'Update linked bill' : 'Include as an extra bill';
    review.disabled = !readable() || !bill?.observationId;
    review.hidden = !bill?.observationId;
    details.hidden = !bill;
    status.hidden = status.textContent === '';
    details.textContent = bill ? (bill.status === 'available' ? `${money(bill.cents)} due ${bill.dueOn}` : reasons[bill.status]) : '';
    const included = [];
    const unavailable = [];
    selectedList.replaceChildren();
    for (const link of selected.values()) {
      const linkedBill = catalog.get(link.id);
      const title = linkedBill?.title ?? `Linked bill due ${link.dueOn}`;
      const matches = linkedBill?.status === 'available' && sameBill(link, linkedBill);
      const reason = !loaded ? 'Checking the bill source.' : !linkedBill ? 'Bill source unavailable.' :
        linkedBill.status !== 'available' ? reasons[linkedBill.status] : 'The amount, date or evidence changed. Review and update the link.';
      const label = matches ? `${title} · ${money(linkedBill.cents)} due ${linkedBill.dueOn}` : `${title} · ${reason}`;
      if (matches) included.push(linkedBill);
      else unavailable.push(label);
      const row = node('p', `${label} `);
      row.append(button(`Remove ${title} from plan`, () => {
        selected.delete(link.id);
        render();
        onChange();
        picker.focus();
      }));
      selectedList.append(row);
    }
    const preview = catalog.get(previewId);
    project({ included, unavailable, preview: preview?.status === 'available' ? preview : null });
    summary.textContent = selected.size ? `Bills from Attention (${selected.size} linked)` : 'Bills from Attention';
  }

  async function refresh() {
    if (!readable()) return;
    const run = ++generation;
    evidenceGeneration += 1;
    evidence.replaceChildren();
    previewId = undefined;
    loading = true;
    loaded = false;
    const previous = picker.value;
    catalog.clear();
    picker.replaceChildren();
    status.textContent = 'Checking current bills…';
    render();
    try {
      const response = await host.request('command-center.v1.finance-plan.bills', { schemaVersion: 1, topicId, linkedIds: [...selected.keys()] });
      if (run !== generation || !readable()) return;
      const { bills, truncated } = response.result ?? response;
      catalog = new Map(bills.map(bill => [bill.id, bill]));
      const placeholder = node('option', 'Select a bill');
      placeholder.value = '';
      picker.append(placeholder);
      for (const bill of catalog.values()) {
        const terms = bill.dueOn && bill.cents !== null ? ` · ${money(bill.cents)} due ${bill.dueOn}` : '';
        const entry = node('option', `${bill.title} · ${bill.topicName}${terms}`);
        entry.value = bill.id;
        picker.append(entry);
      }
      if (catalog.has(previous)) picker.value = previous;
      loaded = true;
      status.textContent = truncated ? 'Showing the first 100 bills and all saved links.' : bills.length ? '' : 'No bills are available from active Topics.';
    } catch (error) {
      if (run === generation && readable()) {
        loaded = true;
        status.textContent = host.redact(error.message || 'Bills are unavailable.');
      }
    } finally {
      if (run === generation && readable()) { loading = false; render(); }
    }
  }

  async function openEvidence() {
    const bill = currentBill();
    if (!readable() || !bill?.observationId) return;
    const run = ++evidenceGeneration;
    const active = () => readable() && run === evidenceGeneration && picker.value === bill.id;
    evidence.replaceChildren(node('p', 'Checking bill evidence…'));
    try {
      const response = await host.request('command-center.v1.open-loops.get', { schemaVersion: 1, loopId: bill.id });
      if (!active()) return;
      const { loop, evidence: items } = response.result ?? response;
      const item = items?.find(item => item.observationId === bill.observationId);
      if (loop?.loopId !== bill.id || loop.topicId !== bill.topicId || loop.revision !== bill.revision || !item || item.topicId !== bill.topicId) {
        throw new Error('The bill evidence changed. Refresh bills to review the current source.');
      }
      evidence.replaceChildren(node('p', item.summary || `${item.sourceKind} · ${item.sourceVersion}`));
      if (item.sourceAvailable === false) { evidence.append(node('p', 'The original source is unavailable.')); return; }
      const version = item.sourceKind === 'email' ? item.sourceReferenceVersion : item.sourceVersion;
      if (['document', 'email'].includes(item.sourceKind) && item.sourceReferenceId && item.sourcePath && version) {
        evidence.append(button('Open original bill evidence', () => {
          if (active()) host.navigation.openPage({ id: 'topic', params: { topicId: bill.topicId, sourceReferenceId: item.sourceReferenceId,
            sourcePath: item.sourcePath, evidenceSourceVersion: version } });
        }));
      }
      if (item.originalEmailStatus === 'available') {
        try {
          const link = node('a', 'Open original email in Outlook');
          link.href = validatedOutlookWebLink(item.originalEmailUrl);
          link.target = '_blank';
          link.rel = 'noopener noreferrer';
          evidence.append(link);
        } catch { /* The recorded Outlook destination is unavailable. */ }
      }
      if (!evidence.querySelector('button, a')) evidence.append(node('p', 'No exact link to the original is currently available.'));
    } catch (error) {
      if (active()) evidence.replaceChildren(node('p', host.redact(error.message || 'The bill evidence is unavailable.')));
    }
  }

  picker.addEventListener('change', () => { evidenceGeneration += 1; evidence.replaceChildren(); render(); }, { signal });
  area.addEventListener('toggle', () => { if (area.open && !loading) void refresh(); }, { signal });
  if (selected.size) area.open = true;
  render();
  return {
    area,
    links() { return [...selected.values()]; },
    apply(links = []) {
      selected.clear();
      for (const link of links) selected.set(link.id, link);
      previewId = undefined;
      render();
      if (selected.size || area.open) { area.open = true; void refresh(); }
    },
    disconnect() {
      generation += 1;
      evidenceGeneration += 1;
      loaded = loading = false;
      previewId = undefined;
      catalog.clear();
      selected.clear();
      picker.replaceChildren();
      evidence.replaceChildren();
      status.textContent = '';
      render();
    }
  };
}
