import { entityReviewNames } from './entity-review-cards.mjs';

export function createEntitySourceSearch({ document, signal, select, entities, truncated, request, current, label, kind, eligible }) {
  let selected;
  const find = () => selected?.entityId === select.value ? selected : entities.find(entity => entity.entityId === select.value);
  if (!truncated) return { find };

  const node = (tag, text) => {
    const element = document.createElement(tag);
    if (text !== undefined) element.textContent = text;
    return element;
  };
  const button = text => {
    const control = node('button', text);
    control.type = 'button';
    return control;
  };
  const panel = node('div');
  const input = node('input');
  input.type = 'search';
  input.maxLength = 160;
  const title = node('label', label + ' ');
  title.append(input);
  const search = button(label);
  const status = node('p');
  status.setAttribute('role', 'status');
  const results = node('div');
  panel.append(title, ' ', search, status, results);
  let addedOption;
  let generation = 0;
  const clear = () => {
    generation++;
    results.replaceChildren();
    status.textContent = '';
  };
  input.addEventListener('input', clear, { signal });

  async function lookup() {
    const query = input.value.trim();
    if (!query || !current()) return;
    clear();
    const lookupGeneration = generation;
    const active = () => !signal.aborted && current() && generation === lookupGeneration;
    status.textContent = 'Searching confirmed Entities…';
    try {
      const result = await request('command-center.v1.entity-history.list', { query });
      if (!active()) return;
      const matches = result.entities.filter(item => item.entityId && Number.isSafeInteger(item.entityRevision)
        && (!kind || item.kind === kind) && (!eligible || eligible(item)));
      if (!matches.length) {
        status.textContent = 'No confirmed matches in these results.';
        return;
      }
      const names = entityReviewNames([...new Map([...entities, ...matches].map(item => [item.entityId, item])).values()]);
      const list = node('ul');
      for (const item of matches) {
        const name = names(item.entityId);
        const row = node('li');
        const use = button('Use ' + name);
        row.append(use);
        list.append(row);
        use.addEventListener('click', () => {
          if (!active() || select.disabled) return;
          selected = { ...item, label: name };
          addedOption?.remove();
          addedOption = undefined;
          if (!entities.some(entity => entity.entityId === item.entityId)) {
            addedOption = node('option', name);
            addedOption.value = item.entityId;
            select.append(addedOption);
          }
          select.value = item.entityId;
          select.dispatchEvent(new Event('change', { bubbles: true }));
          clear();
          select.focus();
        }, { signal });
      }
      status.textContent = '';
      results.replaceChildren(list);
    } catch {
      if (active()) status.textContent = 'Entity search is unavailable.';
    }
  }
  search.addEventListener('click', () => void lookup(), { signal });
  input.addEventListener('keydown', event => {
    if (event.key === 'Enter' && !event.isComposing) {
      event.preventDefault();
      void lookup();
    }
  }, { signal });
  return { panel, find };
}
