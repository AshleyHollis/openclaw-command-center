const categories = { message: 'Message', quote: 'Quote', invoice: 'Invoice', receipt: 'Receipt' };

/** Mount with an owner-authorized entity list and a request-scoped history reader. */
export function mountEntityHistory(container, { entities, read, claimScope, signal }) {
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

  const status = element('p');
  status.setAttribute('role', 'status');
  const list = element('ol');
  const more = button('Load more');
  const refresh = button('Refresh history');
  const claims = element('section');
  claims.setAttribute('aria-label', 'Protected claims');
  const work = element('section');
  work.setAttribute('aria-label', 'Related work');
  const original = element('section');
  original.setAttribute('aria-label', 'Original citation');
  original.tabIndex = -1;
  original.style.overflowWrap = 'anywhere';
  container.replaceChildren(element('h1', 'Entity history'), choiceLabel, refresh, status, claims, work, list, more, original);

  let viewGeneration = 0;
  let originalGeneration = 0;
  let cursor = null;
  let loading = false;
  const current = generation => !active.aborted && generation === viewGeneration;
  const selected = () => chooser.value === '' ? undefined : entities[Number(chooser.value)]?.entity;

  async function open(row) {
    const generation = viewGeneration;
    const opening = ++originalGeneration;
    const entity = selected();
    if (!entity || !current(generation)) return;
    original.replaceChildren();
    status.textContent = 'Opening original…';
    try {
      const result = await read({ entity, originalId: row.id });
      if (!current(generation) || opening !== originalGeneration) return;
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

  function renderClaims(projection) {
    claims.replaceChildren();
    if (!projection?.current?.length) return;
    const facts = element('ul');
    for (const item of projection.current) {
      const markers = [item.kind === 'correction' ? 'user corrected' : 'source asserted',
        item.preferred ? 'preferred for ' + projection.purpose : '', item.conflicting ? 'conflicting' : ''].filter(Boolean);
      facts.append(element('li', item.field + ' · ' + item.value + ' (' + markers.join(', ') + ')'));
    }
    claims.append(element('h2', 'Current claims'), facts);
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
    original.replaceChildren();
    if (!append) {
      list.replaceChildren();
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
        ...(claimScope ? { claimScope } : {}) });
      if (!current(generation)) return;
      list.append(...page.rows.map(render));
      renderClaims(page.claims);
      work.replaceChildren();
      if (page.relatedWork?.length) {
        const list = element('ul');
        for (const item of page.relatedWork) {
          list.append(element('li', item.title + ' · ' + item.state + (item.dueAt ? ' · ' + item.dueAt : '')));
        }
        work.append(element('h2', 'Related work'), list);
      }
      cursor = page.cursor;
      status.textContent = list.childElementCount ? '' : 'No authorized history is available.';
    } catch {
      if (!current(generation)) return;
      list.replaceChildren();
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

  chooser.addEventListener('change', () => void load(), { signal: active });
  refresh.addEventListener('click', () => void load(), { signal: active });
  more.addEventListener('click', () => void load(true), { signal: active });
  active.addEventListener('abort', () => container.replaceChildren(), { once: true });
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
        entities: result.entities, signal,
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
