import { createEntitySourceSearch } from './entity-source-search.mjs';

export function createFiledDocumentIssuer({ document, host, signal }) {
  const node = (tag, text) => {
    const element = document.createElement(tag);
    if (text !== undefined) element.textContent = text;
    return element;
  };
  function button(text) {
    const element = node('button', text);
    element.type = 'button';
    return element;
  }
  const field = (title, control) => {
    const label = node('label', title + ' ');
    label.style.display = 'inline-grid';
    label.style.marginInlineEnd = '0.5rem';
    label.style.marginBlock = '0.25rem';
    control.style.maxInlineSize = '100%';
    label.append(control);
    return label;
  };
  const select = entries => {
    const control = node('select');
    for (const [value, text] of entries) {
      const option = node('option', text);
      option.value = value;
      control.append(option);
    }
    return control;
  };
  const trigger = button('Link filed document');
  const panel = node('section');
  panel.tabIndex = -1;
  panel.setAttribute('aria-label', 'Review filed document issuer');
  let active;
  function reset() {
    const previous = active;
    active = undefined;
    previous?.abort();
    trigger.hidden = true;
    panel.hidden = true;
    panel.replaceChildren();
  }
  reset();
  signal.addEventListener('abort', reset, { once: true });

  function offer({ descriptor, documentSignal, isCurrent }) {
    reset();
    if (!isCurrent() || host.connection.canWrite !== true) return;
    const controller = new AbortController();
    active = controller;
    const lifetime = AbortSignal.any([signal, documentSignal, controller.signal]);
    lifetime.addEventListener('abort', () => { if (active === controller) reset(); }, { once: true });
    const available = () => !lifetime.aborted && isCurrent() && host.connection.canWrite === true;
    const request = async (method, params) => {
      if (!available()) throw new Error('Current document review authority is unavailable.');
      const response = await host.request(method, { schemaVersion: 1, ...params });
      if (!available()) throw new Error('Current document review authority is unavailable.');
      return response?.result ?? response;
    };
    const { sourceKind: _document, ...exact } = descriptor;
    trigger.hidden = false;
    trigger.disabled = false;
    trigger.addEventListener('click', async () => {
      if (!available()) return;
      trigger.disabled = true;
      panel.hidden = false;
      const status = node('p', 'Verifying the original filing…');
      status.setAttribute('role', 'status');
      panel.replaceChildren(status);
      panel.focus();
      try {
        const [source, catalogue] = await Promise.all([
          request('command-center.v1.entity-history.document.review', exact),
          request('command-center.v1.entity-history.list', {})
        ]);
        const companies = catalogue.entities.filter(item => item.kind === 'company' && item.entityId && item.entityRevision);
        const describe = item => companies.some(other => other !== item && other.label === item.label)
          ? item.label + ' · ' + item.entityId.slice(-8) : item.label;
        const previous = source.association;
        const company = select([['', 'Choose a company'], ...companies.map(item => [item.entityId, describe(item)])]);
        const kind = select([['', 'Choose a document type'], ['quote', 'Quote'], ['invoice', 'Invoice'], ['receipt', 'Receipt']]);
        const date = node('input'); date.type = 'date';
        company.value = previous?.entityId ?? '';
        kind.value = previous?.kind ?? '';
        date.value = previous?.date ?? '';
        const controls = node('fieldset');
        const reviewButton = button('Review document link');
        const review = node('div');
        const knowledgeOptions = [];
        const search = node('input');
        search.type = 'search';
        const findCompany = button('Find company');
        const confirmedSearch = createEntitySourceSearch({ document, signal: lifetime, select: company,
          entities: companies, truncated: catalogue.entityListTruncated, request, kind: 'company',
          current: () => available() && !controls.disabled && !company.disabled, label: 'Find confirmed issuer' });
        controls.append(node('legend', 'Filed document issuer'));
        if (confirmedSearch.panel) controls.append(confirmedSearch.panel);
        if (!previous) {
          const knowledge = [field('Company name in Knowledge', search), findCompany];
          if (confirmedSearch.panel) {
            const addCompany = node('details');
            addCompany.append(node('summary', 'Create an issuer from Knowledge'), ...knowledge);
            controls.append(addCompany);
          } else controls.append(...knowledge);
        }
        controls.append(field('Issuer company', company),
          field('Document type', kind), field('Document date (if known)', date), reviewButton, review);
        panel.prepend(controls);
        status.textContent = previous ? 'The selected file already has an issuer link. Review before updating it.' : '';
        findCompany.addEventListener('click', async () => {
          const query = search.value.trim();
          if (!query || !available() || controls.disabled || findCompany.disabled) return;
          findCompany.disabled = true;
          status.textContent = 'Searching Knowledge…';
          review.replaceChildren();
          try {
            const { candidates } = await request('command-center.v1.entity-identity.lookup', { query });
            if (controls.disabled) return;
            for (const item of knowledgeOptions) item.option.remove();
            knowledgeOptions.length = 0;
            const selectable = candidates.filter(item => item.knowledge?.kind === 'company' && !item.entityId && !item.previouslyLinked);
            for (const { knowledge, label, summary } of selectable) {
              const duplicateName = selectable.some(item => item.knowledge !== knowledge && item.label === label);
              const details = [summary, ...(!summary || duplicateName ? ['Record ' + knowledge.recordId.slice(-12)] : [])].filter(Boolean);
              const option = node('option', [label, ...details].join(' · '));
              option.value = 'knowledge-' + knowledgeOptions.length;
              company.append(option);
              knowledgeOptions.push({ option, knowledge, label });
            }
            status.textContent = knowledgeOptions.length ? 'Choose the company that issued the document.' : 'No new company records found.';
          } catch {
            if (available()) status.textContent = 'Company lookup is unavailable.';
          } finally { findCompany.disabled = false; }
        }, { signal: lifetime });
        for (const item of [company, kind, date]) item.addEventListener('change', () => review.replaceChildren(), { signal: lifetime });
        reviewButton.addEventListener('click', () => {
          if (!available() || findCompany.disabled) return;
          const issuer = confirmedSearch.find();
          const selected = knowledgeOptions.find(item => item.option.value === company.value);
          if (!(issuer || selected) || !kind.value) { status.textContent = 'Choose the issuer company and document type.'; return; }
          const intent = Object.freeze({ ...exact, action: 'filed-document-issuer', logicalOperationId: crypto.randomUUID(),
            ...(selected ? { knowledge: selected.knowledge } : { entityId: issuer.entityId, entityRevision: issuer.entityRevision }),
            expectedRevision: previous?.revision ?? null,
            documentKind: kind.value, documentDate: date.value || null });
          const confirm = button('Confirm filed document issuer');
          review.replaceChildren(node('p', (selected ? 'Create an Entity for ' + selected.option.textContent + ' and confirm it' : 'Confirm ' + describe(issuer))
            + ' as the issuer of this ' + intent.documentKind +
            (intent.documentDate ? ' dated ' + intent.documentDate : ' with date unknown') + '.'), confirm);
          confirm.focus();
          confirm.addEventListener('click', async () => {
            if (!available() || confirm.disabled) return;
            controls.disabled = true;
            confirm.disabled = true;
            status.textContent = 'Recording the issuer link…';
            try {
              const receipt = await request('command-center.v1.entity-identity.confirm', intent);
              if (receipt?.referenceId !== exact.referenceId || !Number.isSafeInteger(receipt.associationRevision)
                || (selected && (!receipt.entityId || receipt.entityRevision !== 1))) {
                throw new Error('Confirmation outcome unknown.');
              }
              status.textContent = 'Filed document issuer confirmed.';
              trigger.disabled = false;
            } catch (error) {
              if (!available()) return;
              if (['conflict', 'not-found', 'invalid-request', 'source-recovery'].includes(error?.code)) {
                status.textContent = 'The file or issuer changed. Reopen the exact filed document and review it again.';
                trigger.disabled = false;
              } else {
                status.textContent = 'The confirmation outcome is unknown.';
                for (const control of [company, kind, date, reviewButton, search, findCompany]) control.disabled = true;
                controls.disabled = false;
                confirm.textContent = 'Retry the same confirmation';
                confirm.disabled = false;
              }
            }
          }, { signal: lifetime });
        }, { signal: lifetime });
      } catch {
        if (available()) {
          status.textContent = 'The exact original filing or the issuer catalogue is unavailable.';
          trigger.disabled = false;
        }
      }
    }, { signal: lifetime });
  }
  return { trigger, panel, offer, reset };
}
