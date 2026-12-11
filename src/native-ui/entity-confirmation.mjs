import { entityReviewNames } from './entity-review-cards.mjs';
import { createEntitySourceSearch } from './entity-source-search.mjs';

export function createEntityConfirmation({ document, entities, signal, lookup, request, catalogueLimited, confirm, canWrite, onConfirmed, notice }) {
  const nameForEntity = entityReviewNames(entities.filter(item => item.entityId));
  const element = (tag, text) => {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    return node;
  };
  const button = (text, type = 'button') => {
    const control = element('button', text);
    control.type = type;
    return control;
  };
  const label = (text, control) => {
    const wrapper = element('label', text + ' ');
    wrapper.style.display = 'inline-grid';
    wrapper.style.gap = '0.2rem';
    control.style.maxInlineSize = '100%';
    wrapper.append(control);
    return wrapper;
  };
  const arrange = form => Object.assign(form.style, { display: 'flex', flexWrap: 'wrap', gap: '0.5rem', alignItems: 'end' });
  const option = (text, value) => {
    const item = element('option', text);
    item.value = value;
    return item;
  };
  const control = (entries, prompt) => {
    const select = element('select');
    select.required = true;
    select.append(option(prompt, ''), ...entries.map(({ entityId }) => option(nameForEntity(entityId), entityId)));
    return select;
  };
  const panel = element('details');
  panel.open = Boolean(notice);
  const status = element('p', notice ?? '');
  status.setAttribute('role', 'status');
  const searchForm = element('form');
  arrange(searchForm);
  const search = element('input');
  search.type = 'search';
  search.maxLength = 160;
  search.required = true;
  searchForm.append(label('Person or company name', search), button('Find in Knowledge', 'submit'));
  const results = element('ul');
  const review = element('section');
  review.setAttribute('aria-label', 'Review Entity confirmation');
  review.tabIndex = -1;
  const fieldset = element('fieldset');
  fieldset.append(searchForm, results, review);
  const retry = button('Retry the same confirmation');
  retry.hidden = true;
  panel.append(element('summary', 'Confirm identities and affiliations'), fieldset, status, retry);
  let searchGeneration = 0;
  let pending;
  let saving = false;
  const allowed = () => !signal.aborted && canWrite();

  async function submitConfirmation() {
    if (!allowed() || !pending || saving) return;
    saving = true;
    fieldset.disabled = true;
    retry.disabled = true;
    status.textContent = 'Saving confirmation…';
    try {
      await confirm(pending.input);
      if (allowed()) onConfirmed(pending.message);
    } catch (error) {
      if (!allowed()) return;
      if (['conflict', 'invalid-request', 'intent-mismatch'].includes(error?.code)) {
        const editingDates = Boolean(pending.input.affiliationId);
        pending = undefined;
        fieldset.disabled = false;
        retry.hidden = true;
        review.replaceChildren();
        results.replaceChildren();
        if (editingDates) clearAffiliationEdit?.();
        status.textContent = editingDates ? 'The affiliation changed or was refused. Refresh history before reviewing it again.'
          : 'The selection changed or was refused. Review the current records and try again.';
      } else {
        retry.hidden = false;
        status.textContent = 'The confirmation outcome is unknown. Retry the same confirmation to recover it.';
      }
    } finally {
      saving = false;
      retry.disabled = false;
    }
  }
  function confirmSelection(intent, message) {
    if (!allowed() || pending) return;
    pending = { input: { schemaVersion: 1, ...intent, logicalOperationId: crypto.randomUUID() }, message };
    searchGeneration++;
    void submitConfirmation();
  }
  retry.addEventListener('click', () => void submitConfirmation(), { signal });

  searchForm.addEventListener('submit', async event => {
    event.preventDefault();
    const query = search.value.trim();
    if (!allowed() || !query || pending) return;
    const generation = ++searchGeneration;
    results.replaceChildren();
    review.replaceChildren();
    status.textContent = 'Searching Knowledge…';
    try {
      const { candidates } = await lookup(query);
      if (!allowed() || searchGeneration !== generation) return;
      for (const candidate of candidates) {
        const { knowledge, label, summary, entityId, previouslyLinked } = candidate;
        const identity = label + ' · ' + (knowledge.kind === 'company' ? 'Company' : 'Person');
        const ambiguous = candidates.some(other => other !== candidate && other.label === label && other.knowledge.kind === knowledge.kind);
        const details = [summary, ...(ambiguous || !summary ? ['Record ' + knowledge.recordId.slice(-12)] : [])].filter(Boolean).join(' · ');
        const row = element('li', identity + ' · ' + details + ' ');
        if (entityId) row.append(element('span', 'Already confirmed'));
        else if (previouslyLinked) row.append(element('span', 'Previously linked to an Entity'));
        else {
          const choose = button('Review record');
          choose.setAttribute('aria-label', 'Review ' + identity + ' · ' + details);
          choose.addEventListener('click', () => {
            const create = button('Confirm Entity');
            create.addEventListener('click', () => confirmSelection({ action: 'establish', knowledge }, 'Entity confirmed.'), { signal });
            review.replaceChildren(element('h3', identity), element('p', details), create);
            review.focus();
          }, { signal });
          row.append(choose);
        }
        results.append(row);
      }
      status.textContent = candidates.length ? '' : 'No matching person or company records.';
    } catch {
      if (allowed() && searchGeneration === generation) status.textContent = 'Knowledge lookup is unavailable.';
    }
  }, { signal });

  const people = entities.filter(item => item.entityId && item.kind === 'person');
  const companies = entities.filter(item => item.entityId && item.kind === 'company');
  let affiliationEditControl;
  let clearAffiliationEdit;
  if (people.length && companies.length || catalogueLimited) {
    const form = element('form');
    arrange(form);
    const person = control(people, 'Select a person');
    const company = control(companies, 'Select a company');
    const relationship = element('select');
    relationship.append(option('Works for', 'employment'), option('Represents', 'represents'));
    const from = element('input'); from.type = 'date';
    const until = element('input'); until.type = 'date';
    const title = element('h3', 'Add an affiliation');
    title.style.flexBasis = '100%';
    const cancel = button('Cancel edit');
    cancel.hidden = true;
    let editing;
    const editOptions = [];
    const searchOptions = { document, signal, request, truncated: catalogueLimited,
      current: () => allowed() && !pending && !editing };
    const personSearch = createEntitySourceSearch({ ...searchOptions, entities: people, select: person,
      kind: 'person', label: 'Find confirmed person' });
    const companySearch = createEntitySourceSearch({ ...searchOptions, entities: companies, select: company,
      kind: 'company', label: 'Find confirmed company' });
    const searchPanels = [personSearch.panel, companySearch.panel].filter(Boolean);
    form.append(title, ...searchPanels, label('Person', person), label('Company', company), label('Relationship', relationship),
      label('Effective from (if known)', from), label('Ends before (if known)', until),
      button('Review affiliation', 'submit'), cancel);
    clearAffiliationEdit = () => {
      if (!editing || pending) return;
      editing = undefined;
      for (const item of editOptions.splice(0)) item.remove();
      for (const panel of searchPanels) panel.hidden = false;
      person.disabled = company.disabled = relationship.disabled = false;
      person.value = company.value = from.value = until.value = '';
      relationship.value = 'employment';
      title.textContent = 'Add an affiliation';
      cancel.hidden = true;
      review.replaceChildren();
    };
    cancel.addEventListener('click', () => {
      clearAffiliationEdit();
      person.focus();
    }, { signal });
    affiliationEditControl = item => {
      const party = (entries, entityId, revision, label) => {
        if (typeof entityId !== 'string' || !entityId) return null;
        const known = entries.find(entry => entry.entityId === entityId);
        if (!Number.isSafeInteger(revision) || revision < 1 || !label) {
          return known ? { ...known, label: nameForEntity(entityId) } : null;
        }
        return { entityId, entityRevision: revision,
          label: known ? nameForEntity(entityId) : label + ' · ' + entityId.slice(-8) };
      };
      const parties = [
        party(people, item.personId, item.personRevision, item.personLabel),
        party(companies, item.companyId, item.companyRevision, item.companyLabel)
      ];
      if (!item.affiliationId || !Number.isSafeInteger(item.revision) || item.revision < 1
        || parties.some(entry => !entry)
        || !['employment', 'represents'].includes(item.kind)) return null;
      const edit = button('Edit affiliation dates');
      edit.setAttribute('aria-label', 'Edit affiliation dates for ' + item.label);
      edit.addEventListener('click', () => {
        if (!allowed() || pending) return;
        clearAffiliationEdit();
        editing = { item, person: parties[0], company: parties[1] };
        for (const [select, chosen] of [[person, editing.person], [company, editing.company]]) {
          select.value = chosen.entityId;
          if (select.value === chosen.entityId) continue;
          const added = option(chosen.label, chosen.entityId);
          select.append(added);
          select.value = chosen.entityId;
          editOptions.push(added);
        }
        for (const panel of searchPanels) panel.hidden = true;
        relationship.value = item.kind;
        person.disabled = company.disabled = relationship.disabled = true;
        from.value = item.from ?? '';
        until.value = item.until ?? '';
        title.textContent = 'Edit affiliation dates';
        cancel.hidden = false;
        review.replaceChildren();
        status.textContent = '';
        panel.open = true;
        from.focus();
      }, { signal });
      return edit;
    };
    form.addEventListener('submit', event => {
      event.preventDefault();
      if (!allowed() || pending) return;
      const selectedPerson = editing?.person ?? personSearch.find();
      const selectedCompany = editing?.company ?? companySearch.find();
      if (!selectedPerson || !selectedCompany) return;
      if (from.value && until.value && from.value >= until.value) {
        status.textContent = 'The end date must follow the start date.';
        return;
      }
      const intent = { action: 'affiliate', affiliationId: editing?.item.affiliationId ?? null, expectedRevision: editing?.item.revision ?? null,
        relationship: relationship.value,
        personId: selectedPerson.entityId, personRevision: selectedPerson.entityRevision,
        companyId: selectedCompany.entityId, companyRevision: selectedCompany.entityRevision, from: from.value || null, until: until.value || null };
      const save = button('Confirm affiliation');
      save.addEventListener('click', () => confirmSelection(intent,
        intent.affiliationId ? 'Affiliation dates updated.' : 'Affiliation confirmed.'), { signal });
      review.replaceChildren(element('h3', 'Review affiliation'),
        element('p', (people.includes(selectedPerson) ? nameForEntity(intent.personId) : selectedPerson.label)
          + (intent.relationship === 'employment' ? ' works for ' : ' represents ')
          + (companies.includes(selectedCompany) ? nameForEntity(intent.companyId) : selectedCompany.label)),
        element('p', (intent.from ? 'From ' + intent.from : 'Start date unknown') + (intent.until ? ' · Ends before ' + intent.until : '')), save);
      status.textContent = '';
      review.focus();
    }, { signal });
    fieldset.insertBefore(form, review);
  }
  return { panel, affiliationEditControl, clearAffiliationEdit };
}
