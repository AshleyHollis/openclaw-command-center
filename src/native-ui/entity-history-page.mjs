import { readNativeDocument } from './note-read.mjs';

const categories = { message: 'Message', quote: 'Quote', invoice: 'Invoice', receipt: 'Receipt', note: 'Note' };

/** Mount with an owner-authorized entity list and a request-scoped history reader. */
export function mountEntityHistory(container, { entities, read, claimScope, signal, refreshCatalog, readDocument }) {
  const document = container.ownerDocument;
  const lifetime = new AbortController();
  const active = signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal;
  const element = (tag, text) => {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    return node;
  };
  const button = label => {
    const node = element('button', label);
    node.type = 'button';
    return node;
  };

  const chooser = element('select');
  const choiceLabel = element('label', 'Person or company ');
  choiceLabel.append(chooser);
  for (const [index, choice] of entities.entries()) {
    const option = element('option', choice.label);
    option.value = String(index);
    chooser.append(option);
  }

  const filters = element('form');
  filters.setAttribute('aria-label', 'History filters');
  const labelControl = (title, control) => {
    const label = element('label', title + ' ');
    label.append(control);
    return label;
  };
  const kind = element('select');
  const all = element('option', 'All sources');
  all.value = '';
  kind.append(all);
  for (const [value, label] of Object.entries(categories)) {
    const option = element('option', label);
    option.value = value;
    kind.append(option);
  }
  const since = element('input'); since.type = 'date';
  const until = element('input'); until.type = 'date';
  const apply = button('Apply filters'); apply.type = 'submit';
  filters.append(labelControl('Source type', kind), labelControl('From', since), labelControl('Through', until), apply);

  const status = element('p');
  status.setAttribute('role', 'status');
  const list = element('ol');
  const more = button('Load more');
  const refresh = button('Refresh history');
  const identityDetails = element('section');
  identityDetails.setAttribute('aria-label', 'Entity names and relationships');
  const claims = element('section');
  claims.setAttribute('aria-label', 'Protected claims');
  const work = element('section');
  work.setAttribute('aria-label', 'Related work');
  const original = element('section');
  original.setAttribute('aria-label', 'Original citation');
  original.tabIndex = -1;
  original.style.overflowWrap = 'anywhere';
  container.replaceChildren(element('h1', 'Entity history'), choiceLabel, refresh, filters, status, identityDetails, claims, work, list, more, original);

  let originalUrl;
  const clearOriginal = () => {
    if (originalUrl) URL.revokeObjectURL(originalUrl);
    originalUrl = undefined;
    original.replaceChildren();
  };
  let viewGeneration = 0;
  let originalGeneration = 0;
  let cursor = null;
  let filter;
  let loading = false;
  const current = generation => !active.aborted && generation === viewGeneration;
  const selected = () => chooser.value === '' ? undefined : entities[Number(chooser.value)]?.entity;

  async function open(row) {
    const generation = viewGeneration;
    const opening = ++originalGeneration;
    const entity = selected();
    if (!entity || !current(generation)) return;
    clearOriginal();
    status.textContent = 'Opening original…';
    try {
      const result = await read({ entity, originalId: row.id });
      if (!current(generation) || opening !== originalGeneration) return;
      if (result.document) {
        if (!readDocument) throw new Error('Original document is unavailable.');
        const { bytes } = await readDocument(result.document);
        if (!current(generation) || opening !== originalGeneration) return;
        originalUrl = URL.createObjectURL(bytes);
        const download = element('a', 'Download original');
        download.href = originalUrl;
        download.download = result.document.path.split('/').at(-1);
        original.replaceChildren(element('h2', row.label), download);
        status.textContent = '';
        original.focus();
        return;
      }
      const source = element('pre', result.text);
      source.style.whiteSpace = 'pre-wrap';
      const range = result.startLine === result.endLine ? 'Line ' + result.startLine
        : 'Lines ' + result.startLine + '–' + result.endLine;
      original.replaceChildren(element('h2', row.label), element('p', range), source);
      status.textContent = '';
      original.focus();
    } catch {
      if (current(generation) && opening === originalGeneration) status.textContent = 'The original is unavailable.';
    }
  }

  async function openWork(item) {
    const generation = viewGeneration;
    const opening = ++originalGeneration;
    const entity = selected();
    if (!entity || !current(generation)) return;
    clearOriginal();
    status.textContent = 'Opening related work…';
    try {
      const result = await read({ entity, workId: item.loopId });
      if (!current(generation) || opening !== originalGeneration) return;
      original.replaceChildren(element('h2', result.work.title), element('p', result.work.state),
        ...(result.work.dueAt ? [element('p', 'Due ' + result.work.dueAt)] : []));
      status.textContent = '';
      original.focus();
    } catch {
      if (current(generation) && opening === originalGeneration) status.textContent = 'The related work is unavailable.';
    }
  }
  function render(row) {
    const item = element('li');
    const time = row.date ? element('time', row.date) : element('span', 'Date unknown');
    if (row.date) time.dateTime = row.date;
    const action = button('Open original');
    action.setAttribute('aria-label', 'Open original for ' + row.label);
    action.addEventListener('click', () => void open(row), { signal: active });
    item.append(time, element('span', ' · ' + categories[row.kind] + ' · ' + row.label + ' '), action);
    return item;
  }

  function renderIdentity(details) {
    identityDetails.replaceChildren();
    if (details?.aliases.length) identityDetails.append(element('p', 'Also known as ' + details.aliases.join(', ')));
    if (details?.relationships.length) {
      const history = element('ul');
      for (const item of details.relationships) {
        const row = element('li', item.kind + ' · ' + item.label + (item.from ? ' · ' + item.from : ' · Start date unknown')
          + (item.until ? ' to ' + item.until : ''));
        const evidence = button('Open relationship evidence');
        evidence.addEventListener('click', () => void open({ id: item.bindingId, label: item.label }), { signal: active });
        row.append(' ', evidence);
        history.append(row);
      }
      identityDetails.append(element('h2', 'Relationship history'), history);
    }
  }

  function renderClaims(projection) {
    claims.replaceChildren();
    if (!projection) return;
    const facts = element('ul');
    for (const item of projection.current) {
      const markers = [item.kind === 'correction' ? 'user corrected' : 'source asserted',
        item.preferred ? 'preferred for ' + projection.purpose : '', item.conflicting ? 'conflicting' : ''].filter(Boolean);
      facts.append(element('li', item.field + ' · ' + item.value + ' (' + markers.join(', ') + ')'));
    }
    if (facts.childElementCount) claims.append(element('h2', 'Current claims'), facts);
    if (projection.history?.length) {
      const details = element('details');
      details.append(element('summary', 'Claim history'));
      const history = element('ul');
      const unknownDates = new Set((projection.uncertainty ?? []).map(item => item.lineageId));
      for (const item of projection.history) {
        const origin = item.kind === 'correction' ? 'User correction' : item.kind === 'preference' ? 'User preference' : 'Source assertion';
        const entry = element('li', origin + ' · ' + item.field + (item.value ? ' · ' + item.value : '')
          + (unknownDates.has(item.lineageId) ? ' · Effective date unknown' : item.from ? ' · Effective ' + item.from : ''));
        const action = button('Open claim evidence');
        action.addEventListener('click', () => void open({ id: item.bindingId, label: origin + ' · ' + item.field }), { signal: active });
        entry.append(' ', action);
        history.append(entry);
      }
      details.append(history);
      claims.append(details);
    }
  }

  async function load(append = false) {
    if (active.aborted || (append && (loading || !cursor))) return;
    const generation = ++viewGeneration;
    const entity = selected();
    const continuation = append ? cursor : null;
    loading = true;
    cursor = null;
    more.hidden = !append;
    more.disabled = true;
    clearOriginal();
    if (!append) {
      list.replaceChildren();
      identityDetails.replaceChildren();
      claims.replaceChildren();
      work.replaceChildren();
    }
    if (!entity) {
      status.textContent = 'No entities are available.';
      loading = false;
      return;
    }
    status.textContent = 'Loading history…';
    try {
      const page = await read({ entity, limit: 12, ...(continuation ? { cursor: continuation } : {}),
        ...(claimScope ? { claimScope } : {}), ...(filter ? { filter } : {}) });
      if (!current(generation)) return;
      list.append(...page.rows.map(render));
      renderIdentity(page.identityDetails);
      renderClaims(page.claims);
      work.replaceChildren();
      if (page.relatedWork?.length) {
        const list = element('ul');
        for (const item of page.relatedWork) {
          const row = element('li', item.title + ' · ' + item.state + (item.dueAt ? ' · ' + item.dueAt : ''));
          const details = button('Open work');
          details.setAttribute('aria-label', 'Open work for ' + item.title);
          details.addEventListener('click', () => void openWork(item), { signal: active });
          row.append(' ', details);
          list.append(row);
        }
        work.append(element('h2', 'Related work'), list);
      }
      cursor = page.cursor;
      status.textContent = list.childElementCount ? '' : filter ? 'No history matches these filters.' : 'No authorized history is available.';
    } catch {
      if (!current(generation)) return;
      list.replaceChildren();
      identityDetails.replaceChildren();
      claims.replaceChildren();
      work.replaceChildren();
      status.textContent = 'History is unavailable. Refresh to try again.';
    } finally {
      if (current(generation)) {
        loading = false;
        more.hidden = cursor === null;
        more.disabled = cursor === null;
        if (append && cursor === null) refresh.focus();
      }
    }
  }

  filters.addEventListener('submit', event => {
    event.preventDefault();
    if (since.value && until.value && since.value > until.value) {
      status.textContent = 'The start date must be on or before the end date.';
      return;
    }
    filter = { ...(kind.value ? { kind: kind.value } : {}), ...(since.value ? { since: since.value } : {}),
      ...(until.value ? { until: until.value } : {}) };
    if (!Object.keys(filter).length) filter = undefined;
    void load();
  }, { signal: active });
  chooser.addEventListener('change', () => void load(), { signal: active });
  refresh.addEventListener('click', () => refreshCatalog ? refreshCatalog() : void load(), { signal: active });
  more.addEventListener('click', () => void load(true), { signal: active });
  active.addEventListener('abort', () => { clearOriginal(); container.replaceChildren(); }, { once: true });
  void load();
  return () => lifetime.abort();
}

export function mountNativeEntityHistory(container, context) {
  const host = context.host;
  const lifetime = new AbortController();
  const signal = AbortSignal.any([lifetime.signal, context.signal, host.signal]);
  const document = container.ownerDocument;
  let presented = context.presented;
  let generation = 0;
  let unmount;
  const readable = () => !signal.aborted && presented && host.connection.connected && host.connection.canRead;
  async function render() {
    const onPage = ++generation;
    unmount?.();
    unmount = undefined;
    container.replaceChildren();
    if (!readable()) return;
    const status = document.createElement('p');
    status.setAttribute('role', 'status');
    status.textContent = 'Loading Entity history…';
    container.append(status);
    const current = () => readable() && onPage === generation;
    try {
      const response = await host.request('command-center.v1.entity-history.list', { schemaVersion: 1 });
      if (!current()) return;
      const result = response?.result ?? response;
      if (!result?.configured) {
        status.textContent = 'Entity history has no approved sources.';
        return;
      }
      unmount = mountEntityHistory(container, {
        entities: result.entities, signal, refreshCatalog: () => void render(),
        readDocument: descriptor => readNativeDocument({
          signal,
          request: (method, params) => {
            if (!current()) throw new Error('Entity history is unavailable.');
            return host.request(method, params);
          }
        }, descriptor),
        read: async input => {
          if (!current()) throw new Error('Entity history is unavailable.');
          const response = await host.request('command-center.v1.entity-history.read', { schemaVersion: 1, ...input });
          if (!current()) throw new Error('Entity history is unavailable.');
          return response?.result ?? response;
        }
      });
    } catch {
      if (current()) status.textContent = 'Entity history is unavailable.';
    }
  }
  let connected = readable();
  const unsubscribe = host.subscribe(() => {
    const next = readable();
    if (connected !== next) {
      connected = next;
      void render();
    }
  });
  void render();
  return {
    update(next) {
      if (presented === next.presented) return;
      presented = next.presented;
      connected = readable();
      void render();
    },
    dispose() {
      lifetime.abort();
      unsubscribe();
      unmount?.();
      container.replaceChildren();
    }
  };
}
