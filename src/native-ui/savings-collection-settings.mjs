import { retailerCollectionTargets } from './savings-comparison.mjs';
import { eligibleRetailerNodes } from './retailer-nodes.mjs';

export function mountSavingsCollectionSettings({ node, button, field, onChange, host, signal, readable, topicId, topicRevision }) {
  const root = node('details');
  const form = node('fieldset');
  const status = node('p');
  status.setAttribute('role', 'status');
  const select = node('select');
  select.required = true;
  const desktop = node('select');
  desktop.required = true;
  const nodeStatus = node('p');
  nodeStatus.setAttribute('role', 'status');
  const time = node('input');
  time.type = 'time';
  time.required = true;
  const zone = node('p');
  const selectionHelp = node('p', 'Open a watched comparison with a selected store and retailer listing to choose its collection source.');
  let source;
  let options = [];
  let timeZone;
  let priorKey;
  let savedNodeId;
  let nodes = [];
  let nodeLoad = 0;
  let listingNodes = false;
  let reviewRevision;
  let reviewing = false;
  let reviewGeneration = 0;
  let reviewed = false;
  let scheduleState;
  let stageOperation;
  let enableOperation;
  let configRevision;
  let checkingStage = false;
  let stageWritable = false;
  const reviewStatus = node('p');
  reviewStatus.setAttribute('role', 'status');
  const reviewDetails = node('div');
  const stageStatus = node('p');
  stageStatus.setAttribute('role', 'status');

  const save = button('Save daily collection settings', () => {
    if (!form.disabled && select.reportValidity() && desktop.reportValidity() && time.reportValidity() &&
        nodes.some(item => item.nodeId === desktop.value)) {
      onChange({ action: 'collect-daily', source,
        collection: { ...options[select.selectedIndex - 1].target, nodeId: desktop.value, localTime: time.value, timeZone } });
    }
  });
  const remove = button('Remove collection settings', () => onChange({ action: 'remove-collection' }));
  const refresh = button('Refresh Computer Use nodes', () => void loadNodes());
  const review = button('Review daily schedule', () => void loadSchedule());
  const stage = button('Stage disabled schedule', () => void checkStage('stage'));
  const check = button('Check staged schedule', () => void checkStage('status'));
  const enable = button('Enable daily collection', () => void checkStage('enable'));

  function renderStage() {
    stage.hidden = !reviewed || !stageWritable || ['staged', 'enable-recovery', 'active'].includes(scheduleState);
    stage.disabled = checkingStage || reviewing;
    stage.textContent = scheduleState === 'stage-recovery' ? 'Recover staged schedule'
      : scheduleState === 'pending' || stageOperation ? 'Retry schedule staging' : 'Stage disabled schedule';
    check.hidden = !savedNodeId;
    check.disabled = !Number.isSafeInteger(reviewRevision) || checkingStage || reviewing;
    enable.hidden = !reviewed || !stageWritable || !configRevision || !['staged', 'enable-recovery'].includes(scheduleState);
    enable.disabled = checkingStage || reviewing;
    enable.textContent = scheduleState === 'enable-recovery' ? 'Verify schedule activation' : 'Enable daily collection';
  }

  async function checkStage(action) {
    const write = action !== 'status';
    if (!readable() || checkingStage || reviewing || !Number.isSafeInteger(reviewRevision) || (write && (!reviewed || !stageWritable)) ||
        (action === 'enable' && enable.hidden)) return;
    const generation = reviewGeneration;
    const current = () => readable() && generation === reviewGeneration;
    checkingStage = true;
    stageStatus.textContent = action === 'enable' ? 'Verifying daily collection with OpenClaw…'
      : write ? 'Requesting the disabled schedule…' : 'Checking OpenClaw for the staged schedule…';
    renderStage();
    try {
      const params = { schemaVersion: 1, topicId };
      if (write) Object.assign(params, { expectedRevision: reviewRevision, expectedTopicRevision: topicRevision });
      if (action === 'stage') params.logicalOperationId = stageOperation ??= crypto.randomUUID();
      if (action === 'enable') Object.assign(params, { expectedConfigRevision: configRevision,
        logicalOperationId: enableOperation ??= crypto.randomUUID() });
      const response = await host.request(`command-center.v1.finance-plan.retailer-schedule-${action}`, params);
      if (!current()) return;
      const state = response.result ?? response;
      scheduleState = state.status;
      configRevision = state.configRevision;
      if (state.logicalOperationId) enableOperation = state.logicalOperationId;
      stageStatus.textContent = {
        staged: 'The schedule is staged in OpenClaw. Daily collection is paused.',
        pending: 'OpenClaw has yet to return the staged job. Check its status before retrying.',
        'stage-recovery': 'OpenClaw has the exact disabled schedule. Recover its staging receipt before enabling collection.',
        unprepared: 'No schedule has been staged.',
        active: 'Daily collection is enabled in OpenClaw.',
        'enable-recovery': 'OpenClaw enabled the job. Verify activation to confirm the original request.'
      }[scheduleState] ?? '';
    } catch (error) {
      if (current()) stageStatus.textContent = host.redact(error.message || 'OpenClaw could not verify schedule staging.');
    } finally {
      if (current()) { checkingStage = false; renderStage(); }
    }
  }

  async function loadSchedule() {
    if (review.disabled || !readable() || checkingStage) return;
    const generation = ++reviewGeneration;
    const current = () => readable() && generation === reviewGeneration;
    reviewing = review.disabled = true;
    reviewed = false;
    renderStage();
    reviewDetails.replaceChildren();
    reviewStatus.textContent = 'Checking the saved listing and Computer Use node…';
    try {
      const response = await host.request('command-center.v1.finance-plan.retailer-schedule-preview', {
        schemaVersion: 1, topicId, expectedTopicRevision: topicRevision, expectedRevision: reviewRevision
      });
      if (!current()) return;
      const { productName, count, size, unit, store, area, channel, listingUrl, nodeName, localTime, timeZone } = response.result ?? response;
      const link = node('a', 'Open retailer listing');
      link.href = listingUrl;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      reviewDetails.replaceChildren(
        node('p', `${productName} · ${count} × ${size} ${unit} · ${store} · ${area} · ${channel}`),
        node('p', `Daily at ${localTime} (${timeZone}) on ${nodeName}.`),
        link
      );
      reviewStatus.textContent = 'Listing and node verified.';
      reviewed = true;
    } catch (error) {
      if (current()) reviewStatus.textContent = host.redact(error.message || 'The daily schedule could not be verified.');
    } finally {
      if (current()) { reviewing = review.disabled = false; renderStage(); }
    }
  }

  function renderNodes(selectedId = desktop.value || savedNodeId) {
    const prompt = node('option', 'Choose a node');
    prompt.value = '';
    const names = new Map();
    for (const item of nodes) names.set(item.name, (names.get(item.name) ?? 0) + 1);
    desktop.replaceChildren(prompt, ...nodes.map(item => {
      const suffix = names.get(item.name) > 1 ? ' · ' + item.nodeId.slice(-8) : '';
      const option = node('option', item.name + suffix);
      option.value = item.nodeId;
      return option;
    }));
    desktop.value = nodes.some(item => item.nodeId === selectedId) ? selectedId : '';
    desktop.disabled = !nodes.length || listingNodes;
    save.disabled = desktop.disabled;
  }

  async function loadNodes() {
    if (!readable() || listingNodes) return;
    const run = ++nodeLoad;
    listingNodes = true;
    refresh.disabled = true;
    desktop.disabled = save.disabled = true;
    nodeStatus.textContent = 'Checking connected Computer Use nodes…';
    try {
      const response = await host.request('node.list', {});
      if (!readable() || run !== nodeLoad) return;
      nodes = eligibleRetailerNodes(response?.result ?? response);
      nodeStatus.textContent = savedNodeId && !nodes.some(item => item.nodeId === savedNodeId)
        ? 'The saved node is unavailable. Reconnect it or choose another connected node.'
        : nodes.length ? '' : 'Connect an approved Computer Use node and refresh.';
    } catch {
      if (!readable() || run !== nodeLoad) return;
      nodes = [];
      nodeStatus.textContent = 'The Computer Use node list is unavailable. Refresh to try again.';
    } finally {
      if (readable() && run === nodeLoad) {
        listingNodes = false;
        refresh.disabled = false;
        renderNodes();
      }
    }
  }

  form.append(node('legend', 'Edge source and daily time'), field('Watched retailer listing', select),
    field('Computer Use node for Edge', desktop), field('Daily collection time', time), zone, save);
  root.append(node('summary', 'Daily retailer collection'), status, selectionHelp, refresh, nodeStatus, form,
    review, reviewStatus, reviewDetails, stage, check, enable, stageStatus, remove);
  root.addEventListener('toggle', () => { if (root.open) void loadNodes(); }, { signal });
  renderNodes();
  return {
    root,
    sync({ watched, current, saved, zoneName, writable, revision }) {
      const key = JSON.stringify([watched, current?.locator.sha256, saved]);
      if (key !== priorKey) {
        priorKey = key;
        source = watched;
        options = retailerCollectionTargets(watched ? current?.data : null);
        const prompt = node('option', 'Choose a listing');
        prompt.value = '';
        select.replaceChildren(prompt, ...options.map(({ name, target: { count, size, unit, store, area, channel } }) =>
          node('option', `${name} · ${count} × ${size} ${unit} · ${store} · ${area} · ${channel}`)));
        const selected = saved ? options.findIndex(({ target }) => Object.keys(target).every(field => target[field] === saved[field])) : -1;
        select.selectedIndex = selected + 1;
        time.value = saved?.localTime ?? '09:00';
      }
      if (savedNodeId !== saved?.nodeId) {
        savedNodeId = saved?.nodeId;
        renderNodes(savedNodeId ?? '');
      }
      if (!readable()) {
        nodeLoad += 1;
        nodes = [];
        listingNodes = false;
        nodeStatus.textContent = '';
        renderNodes();
      }
      const nextRevision = readable() && savedNodeId && Number.isSafeInteger(topicRevision) ? revision : undefined;
      if (reviewRevision !== nextRevision) {
        reviewRevision = nextRevision;
        reviewGeneration += 1;
        reviewing = false;
        reviewed = checkingStage = false;
        scheduleState = stageOperation = enableOperation = configRevision = undefined;
        reviewStatus.textContent = '';
        stageStatus.textContent = '';
        reviewDetails.replaceChildren();
      }
      refresh.disabled = !readable() || listingNodes;
      timeZone = zoneName;
      zone.textContent = timeZone ? `Time zone · ${timeZone}` : '';
      status.textContent = saved
        ? `Collection settings saved · ${saved.count} × ${saved.size} ${saved.unit} · ${saved.store} · ${saved.channel} · Daily at ${saved.localTime} ${saved.timeZone}.`
        : 'Choose a listing, a Computer Use node and a time for the daily check.';
      if (saved && !savedNodeId) status.textContent += ' Choose a node before activation.';
      selectionHelp.hidden = options.length > 0;
      form.hidden = options.length === 0;
      form.disabled = !writable || !timeZone;
      review.hidden = !savedNodeId;
      review.disabled = !Number.isSafeInteger(reviewRevision) || reviewing;
      stageWritable = writable;
      renderStage();
      remove.hidden = !saved;
      remove.disabled = !writable;
    }
  };
}
