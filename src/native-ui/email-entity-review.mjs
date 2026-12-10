import { readVerifiedOutlookAttachment } from './outlook-attachment.mjs';
import { createEntityContactReview } from './entity-contact-review.mjs';
import { createEntitySourceSearch } from './entity-source-search.mjs';

const reviewMethod = 'command-center.v1.entity-history.email.review';
const confirmMethod = 'command-center.v1.entity-identity.confirm';

export function createEmailEntityReview(document, signal) {
  const element = (tag, text) => {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    return node;
  };
  const button = text => {
    const node = element('button', text);
    node.type = 'button';
    return node;
  };
  const field = (text, control) => {
    const label = element('label', text + ' ');
    label.style.display = 'inline-grid';
    label.style.gap = '0.2rem';
    label.style.marginInlineEnd = '0.5rem';
    label.style.marginBlock = '0.25rem';
    control.style.maxInlineSize = '100%';
    label.append(control);
    return label;
  };
  const choices = (prompt, rows) => {
    const select = element('select');
    for (const [value, text] of [['', prompt], ...rows]) {
      const option = element('option', text);
      option.value = value;
      select.append(option);
    }
    return select;
  };
  const trigger = button('Link email to an Entity');
  const panel = element('section');
  panel.setAttribute('aria-label', 'Review retained email');
  panel.style.overflowWrap = 'anywhere';
  panel.tabIndex = -1;
  let activation;
  let fileUrl;
  const discardFile = () => {
    if (fileUrl) URL.revokeObjectURL(fileUrl);
    fileUrl = undefined;
  };
  function reset() {
    const previous = activation;
    activation = undefined;
    previous?.abort();
    discardFile();
    trigger.hidden = true;
    panel.hidden = true;
    panel.replaceChildren();
  }
  reset();
  signal.addEventListener('abort', reset, { once: true });

  async function offer({ host, note, noteSignal, isCurrent }) {
    reset();
    if (!isCurrent()) return;
    const controller = new AbortController();
    activation = controller;
    const active = AbortSignal.any([signal, noteSignal, controller.signal]);
    const available = () => !active.aborted && isCurrent() && host.connection.canWrite === true;
    const request = async (method, params) => {
      if (!available()) throw new Error('Email review is unavailable.');
      const response = await host.request(method, { schemaVersion: 1, ...params });
      if (!available()) throw new Error('Email review is unavailable.');
      return response?.result ?? response;
    };
    const readReview = params => request(reviewMethod, { ...note, ...params });
    try {
      if (!(await readReview({})).evidence) return;
    } catch { return; }
    if (!available()) return;
    trigger.hidden = false;
    active.addEventListener('abort', () => { if (activation === controller) reset(); }, { once: true });
    const status = element('p');
    status.setAttribute('role', 'status');
    const content = element('fieldset');
    content.append(element('legend', 'Email links'));
    const retry = button('Retry the same confirmation');
    retry.hidden = true;
    let pending;
    let running = false;
    let reviewGeneration = 0;

    async function submit() {
      if (!pending || running || !available()) return;
      running = true;
      content.disabled = true;
      retry.disabled = true;
      status.textContent = 'Recording confirmation…';
      try {
        const receipt = await request(confirmMethod, pending);
        const messages = {
          'email-sender': [receipt?.associationRevision, 'Email sender confirmed.'],
          'email-company': [receipt?.associationRevision, 'Company link confirmed.'],
          'quote-issuer': [receipt?.quoteId, 'Quote issuer confirmed.'],
          'request-review': [receipt?.requestId, 'Sender review sent to Attention.']
        };
        const [accepted, message] = messages[pending.action];
        if (!accepted) throw new Error('Confirmation outcome unknown.');
        pending = undefined;
        retry.hidden = true;
        await loadReview(message);
      } catch (error) {
        if (!available()) return;
        if (['conflict', 'invalid-request', 'intent-mismatch'].includes(error?.code)) {
          pending = undefined;
          retry.hidden = true;
          await loadReview('The selection changed or was refused. Review the current evidence.');
        } else {
          retry.hidden = false;
          status.textContent = 'The confirmation outcome is unknown. Retry the same confirmation to recover it.';
        }
      } finally {
        running = false;
        retry.disabled = false;
        content.disabled = Boolean(pending);
      }
    }
    retry.addEventListener('click', () => void submit(), { signal: active });

    function reviewSelection(intent, message, region) {
      if (!available() || pending) return;
      const labels = { 'email-sender': 'Confirm sender', 'email-company': 'Confirm company link', 'quote-issuer': 'Confirm quote issuer' };
      const confirm = button(labels[intent.action]);
      confirm.addEventListener('click', () => {
        if (!available() || pending) return;
        pending = { ...intent, logicalOperationId: crypto.randomUUID() };
        void submit();
      }, { signal: active });
      region.replaceChildren(element('p', message), confirm);
      confirm.focus();
    }

    async function loadReview(notice) {
      const generation = ++reviewGeneration;
      discardFile();
      const controls = element('div');
      content.replaceChildren(element('legend', 'Email links'), controls);
      status.textContent = notice ?? 'Reading the retained email source…';
      try {
        const [review, catalogue] = await Promise.all([
          readReview({ includeOriginal: true }),
          request('command-center.v1.entity-history.list', {})
        ]);
        if (!available() || reviewGeneration !== generation) return;
        if (!review.evidence) throw new Error('Exact retained email unavailable.');
        const entities = (catalogue.entities ?? []).filter(item => item.entityId && item.entityRevision);
        const truncated = catalogue.entityListTruncated;
        if (!entities.length && !truncated) {
          status.textContent = 'Confirm a person or company in Entity history before linking this email.';
          return;
        }
        const describe = item => entities.includes(item) && entities.some(other => other !== item && other.label === item.label)
          ? item.label + ' · ' + item.kind + ' · ' + item.entityId.slice(-8) : item.label;
        const currentReview = () => available() && !pending && !running && reviewGeneration === generation;
        const searchOptions = { document, signal: active, request, truncated, current: currentReview };
        const original = review.original;
        if (original?.status === 'available') {
          const body = element('pre', original.text);
          body.style.whiteSpace = 'pre-wrap';
          const originalView = element('details');
          originalView.append(element('summary', original.subject || 'Original Outlook email'), body);
          controls.append(originalView);
          if (original.sender) controls.append(element('p', 'From ' + [original.sender.label, original.sender.address].filter(Boolean).join(' · ')));
        } else controls.append(element('p', 'The original Outlook email is unavailable. You can review the retained Note.'));
        const sender = choices('Choose a sender', entities.map(item => [item.entityId, describe(item)]));
        const senderSearch = createEntitySourceSearch({ ...searchOptions, select: sender, entities, label: 'Find confirmed email sender' });
        const suggested = !review.sender && review.senderSuggestion
          && entities.find(item => item.entityId === review.senderSuggestion.entityId && item.entityRevision === review.senderSuggestion.entityRevision);
        sender.value = review.sender?.entityId ?? (suggested ? suggested.entityId : '');
        if (suggested) controls.append(element('p', 'Suggested sender from a confirmed email address. Review before linking.'));
        if (review.sender?.entityId && !sender.value) controls.append(element('p', 'A sender is linked. Search to review that Entity.'));
        const senderReview = button('Review sender link');
        const senderConfirmation = element('div');
        senderReview.addEventListener('click', () => {
          const chosen = senderSearch.find();
          if (!chosen) { status.textContent = 'Choose the sender before confirming.'; return; }
          reviewSelection({ ...review.evidence, action: 'email-sender', entityId: chosen.entityId, entityRevision: chosen.entityRevision,
            expectedRevision: review.sender?.revision ?? null }, 'Confirm ' + describe(chosen) + ' as the sender of this email.', senderConfirmation);
        }, { signal: active });
        const contactSlot = element('div');
        let contactGeneration = 0;
        function showContact() {
          const contactView = ++contactGeneration;
          senderConfirmation.replaceChildren();
          contactSlot.replaceChildren();
          const entity = senderSearch.find();
          if (!entity || !original?.sender?.address) return;
          contactSlot.append(createEntityContactReview({ document, signal: active, request, entity: { ...entity, label: describe(entity) },
            isCurrent: () => available() && !pending && contactGeneration === contactView && reviewGeneration === generation,
            evidence: { sourceKind: 'email', ...review.evidence } }));
        }
        sender.addEventListener('change', showContact, { signal: active });
        if (senderSearch.panel) controls.append(senderSearch.panel);
        controls.append(field('Email sender', sender), senderReview, senderConfirmation, contactSlot);
        if (review.identityWork?.length && !review.sender) {
          const work = choices('Choose the affected commitment', review.identityWork.map(item => [item.loopId, item.title]));
          const requestReview = button('Ask for sender review in Attention');
          controls.append(field('Commitment that needs the sender', work), requestReview);
          requestReview.addEventListener('click', async () => {
            if (!available() || running || pending) return;
            const selected = senderSearch.find();
            const commitment = review.identityWork.find(item => item.loopId === work.value);
            if (!selected || !commitment || !Number.isSafeInteger(selected.reviewTopology?.revision) || selected.reviewTopology.merged) {
              status.textContent = 'Choose an independent Entity and the commitment that needs the sender.';
              return;
            }
            running = true;
            content.disabled = true;
            try {
              const selection = { schemaVersion: 1, action: 'preview-email-sender', email: review.evidence,
                workId: commitment.loopId, workRevision: commitment.revision,
                candidate: { entityId: selected.entityId, entityRevision: selected.entityRevision, topologyRevision: selected.reviewTopology.revision } };
              const result = await request('command-center.v1.entity-identity.review.preview', selection);
              pending = { action: 'request-review', logicalOperationId: crypto.randomUUID(), selection, planDigest: result.plan.planDigest,
                expectedRequestId: result.pending?.requestId ?? null, expectedRequestRevision: result.pending?.requestRevision ?? null };
            } catch {
              if (available()) status.textContent = 'The commitment or sender is no longer available for review.';
            } finally {
              running = false;
              content.disabled = Boolean(pending);
            }
            if (pending) void submit();
          }, { signal: active });
        }
        showContact();

        const companies = entities.filter(item => item.kind === 'company');
        if (companies.length || truncated) {
          const company = choices('Choose a company', companies.map(item => [item.entityId, describe(item)]));
          const companySearch = createEntitySourceSearch({ ...searchOptions, select: company, entities: companies,
            label: 'Find confirmed email company', kind: 'company' });
          company.value = review.company?.entityId ?? '';
          if (review.company?.entityId && !company.value) controls.append(element('p', 'A company is linked. Search to review that Entity.'));
          const reviewCompany = button('Review company link');
          const companyConfirmation = element('div');
          company.addEventListener('change', () => companyConfirmation.replaceChildren(), { signal: active });
          reviewCompany.addEventListener('click', () => {
            const chosen = companySearch.find();
            if (!chosen) { status.textContent = 'Choose the company before confirming.'; return; }
            reviewSelection({ ...review.evidence, action: 'email-company', entityId: chosen.entityId,
              entityRevision: chosen.entityRevision, expectedRevision: review.company?.revision ?? null },
            'Include this email in company history for ' + describe(chosen) + '.', companyConfirmation);
          }, { signal: active });
          if (companySearch.panel) controls.append(companySearch.panel);
          controls.append(field('Company for this email', company), reviewCompany, companyConfirmation);
        }
        const files = review.attachments?.files ?? [];
        if (files.length && (companies.length || truncated)) {
          const attachment = choices('Choose an attachment', files.map(item => [
            item.attachmentId, item.name + ' · ' + item.totalBytes + ' bytes' +
              (files.some(other => other !== item && other.name === item.name && other.totalBytes === item.totalBytes)
                ? ' · ' + item.attachmentId.slice(-12) : '')
          ]));
          const preview = button('Verify attachment');
          const quoteControls = element('div');
          let previewGeneration = 0;
          attachment.addEventListener('change', () => {
            previewGeneration++;
            discardFile();
            quoteControls.replaceChildren();
          }, { signal: active });
          preview.addEventListener('click', async () => {
            const selected = files.find(item => item.attachmentId === attachment.value);
            if (!available() || !selected || pending) return;
            const attachmentView = ++previewGeneration;
            const readable = () => available() && reviewGeneration === generation && previewGeneration === attachmentView
              && attachment.value === selected.attachmentId;
            discardFile();
            quoteControls.replaceChildren();
            status.textContent = 'Verifying the original attachment…';
            let prior;
            try {
              const file = await readVerifiedOutlookAttachment(async byteOffset => {
                const page = await readReview({ attachmentId: selected.attachmentId, byteOffset });
                if (page.attachment?.attachmentId !== selected.attachmentId || page.attachment.totalBytes !== selected.totalBytes ||
                  JSON.stringify(page.evidence) !== JSON.stringify(review.evidence)) throw new Error('Quote evidence changed.');
                if (byteOffset === 0) prior = page.quote;
                return page;
              }, readable);
              if (!file || !readable()) return;
              fileUrl = URL.createObjectURL(file.blob);
              const download = element('a', 'Save verified ' + file.name);
              download.href = fileUrl;
              download.download = file.name;
              const company = choices('Choose the issuer', companies.map(item => [item.entityId, describe(item)]));
              const issuerSearch = createEntitySourceSearch({ ...searchOptions, select: company, entities: companies,
                current: () => currentReview() && readable(), label: 'Find confirmed quote issuer', kind: 'company' });
              company.value = prior?.entityId ?? '';
              const date = element('input');
              date.type = 'date';
              date.value = prior?.quoteDate ?? '';
              const start = button('Review quote issuer');
              const quoteConfirmation = element('div');
              const clear = () => quoteConfirmation.replaceChildren();
              company.addEventListener('change', clear, { signal: active });
              date.addEventListener('change', clear, { signal: active });
              start.addEventListener('click', () => {
                const issuer = issuerSearch.find();
                if (!issuer || !readable()) { status.textContent = 'Choose the quote issuer before confirming.'; return; }
                reviewSelection({ ...review.evidence, action: 'quote-issuer', quoteId: prior?.quoteId ?? null, expectedRevision: prior?.revision ?? null,
                  entityId: issuer.entityId, entityRevision: issuer.entityRevision, attachmentId: selected.attachmentId,
                  attachmentRevision: file.revision, quoteDate: date.value || null },
                'Confirm ' + describe(issuer) + ' as the issuer of ' + file.name + (date.value ? ' dated ' + date.value : ' with date unknown') + '.', quoteConfirmation);
              }, { signal: active });
              quoteControls.append(download, ...(prior?.entityId && !company.value ? [element('p', 'An issuer is linked. Search to review that Entity.')] : []),
                ...(issuerSearch.panel ? [issuerSearch.panel] : []),
                field('Quote issuer', company), field('Quote date (if known)', date), start, quoteConfirmation);
              status.textContent = 'Attachment verified. Review the file and confirm its issuer.';
            } catch { if (readable()) status.textContent = 'The exact quote attachment is unavailable.'; }
          }, { signal: active });
          controls.append(field('Original attachment', attachment), preview, quoteControls);
          if (!review.attachments.complete) controls.append(element('p', 'Only the first 50 attachments are listed.'));
        }
        status.textContent = notice ?? '';
      } catch { if (available()) status.textContent = 'The exact retained email is unavailable.'; }
    }
    trigger.addEventListener('click', () => {
      if (!available() || pending) return;
      panel.hidden = false;
      panel.replaceChildren(content, status, retry);
      panel.focus();
      void loadReview();
    }, { signal: active });
  }
  return { trigger, panel, offer, reset };
}
