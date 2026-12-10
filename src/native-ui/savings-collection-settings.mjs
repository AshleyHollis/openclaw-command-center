import { retailerCollectionTargets } from './savings-comparison.mjs';
import { eligibleRetailerNodes } from './retailer-nodes.mjs';
import { createNativeTopicNavigation } from './topic-navigation.mjs';

export function mountSavingsCollectionSettings({ node, button, field, onChange, host, signal, readable, topicId }) {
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
  let collectionSettings;
  const navigation = createNativeTopicNavigation(host);
  const supportsChat = typeof host.dock?.openSession === 'function' || typeof host.sessions?.open === 'function';
  const chatStatus = node('p');
  chatStatus.setAttribute('role', 'status');

  const save = button('Save daily collection settings', () => {
    if (!form.disabled && select.reportValidity() && desktop.reportValidity() && time.reportValidity() &&
        nodes.some(item => item.nodeId === desktop.value)) {
      onChange({ action: 'collect-daily', source,
        collection: { ...options[select.selectedIndex - 1].target, nodeId: desktop.value, localTime: time.value, timeZone } });
    }
  });
  const remove = button('Remove collection settings', () => onChange({ action: 'remove-collection' }));
  const refresh = button('Refresh Computer Use nodes', () => void loadNodes());
  const reviewSchedule = button('Review daily schedule in Chat', () => void openScheduleChat());

  async function openScheduleChat() {
    const current = collectionSettings;
    if (!current?.source?.agent || !current.nodeId || !readable()) return;
    const identity = JSON.stringify(current);
    chatStatus.textContent = 'Opening the Topic Conversation…';
    try {
      await navigation.openPrimary(topicId, {
        agentId: current.source.agent,
        assertCurrent() {
          signal.throwIfAborted();
          if (JSON.stringify(collectionSettings) !== identity) throw new Error('The saved collection changed. Review the current settings.');
        },
        dock: { label: 'Daily retailer schedule', context: { page: 'Savings Review', detail: {
          Request: 'Review the saved daily retailer schedule',
          Time: current.localTime + ' ' + current.timeZone
        } } }
      });
      if (!signal.aborted) chatStatus.textContent = '';
    } catch (error) {
      if (!signal.aborted && error?.name !== 'AbortError') chatStatus.textContent = host.redact(error.message);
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
  root.append(node('summary', 'Daily retailer collection'), status, selectionHelp, refresh, nodeStatus, form, reviewSchedule, chatStatus, remove);
  root.addEventListener('toggle', () => { if (root.open) void loadNodes(); }, { signal });
  renderNodes();
  return {
    root,
    sync({ watched, current, saved, zoneName, writable }) {
      const key = JSON.stringify([watched, current?.locator.sha256, saved]);
      collectionSettings = saved;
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
      refresh.disabled = !readable() || listingNodes;
      timeZone = zoneName;
      zone.textContent = timeZone ? `Time zone · ${timeZone}` : '';
      status.textContent = saved
        ? `Collection settings saved · ${saved.count} × ${saved.size} ${saved.unit} · ${saved.store} · ${saved.channel} · Daily at ${saved.localTime} ${saved.timeZone}. Awaiting activation.`
        : 'Choose a listing, a Computer Use node and a time for the daily check.';
      if (saved && !savedNodeId) status.textContent += ' Choose a node before activation.';
      selectionHelp.hidden = options.length > 0;
      form.hidden = options.length === 0;
      form.disabled = !writable || !timeZone;
      reviewSchedule.hidden = !savedNodeId || !supportsChat;
      reviewSchedule.disabled = !writable;
      remove.hidden = !saved;
      remove.disabled = !writable;
    }
  };
}
