import { createEntitySourceSearch, entityReviewNames } from './entity-source-search.mjs';
import { exactTopicSourcePage } from './topic-source-navigation.mjs';

const inbox = 'command-center.v1.entity-identity.review.inbox';
const confirm = 'command-center.v1.entity-identity.confirm';
const titles = Object.freeze({ 'preview-merge': 'Merge review', 'preview-separation': 'Separation review', 'preview-email-sender': 'Email sender review', allocation: 'Placement review' });
const roles = Object.freeze({ sender: 'sender', recipient: 'recipient', 'document-issuer': 'issuer',
  'referenced-subject': 'subject', person: 'person', company: 'company', assertion: 'claim', correction: 'correction', preference: 'preference' });
const unwrap = response => response?.result ?? response;

export { entityReviewNames };

export function entityReviewEvidence(document, effects, details, name) {
  if (!effects.length) {
    const empty = document.createElement('p');
    empty.textContent = 'No linked evidence is affected.';
    return empty;
  }
  const list = document.createElement('ul');
  for (const effect of effects) {
    const detail = details?.find(candidate => candidate.target.kind === effect.target.kind
      && candidate.target.id === effect.target.id && candidate.target.role === effect.target.role);
    const role = roles[effect.target.role] ?? effect.target.role;
    const attribution = effect.status === 'choose-sender' ? 'Sender unconfirmed'
      : effect.status === 'unresolved' ? 'Placement unresolved'
      : effect.status === 'link-on-approval' ? 'Confirm ' + name(effect.entityId) : 'Goes to ' + name(effect.entityId);
    const item = document.createElement('li');
    item.textContent = [detail?.type ?? effect.target.kind, detail?.name, detail?.date, role, attribution].filter(Boolean).join(' · ');
    list.append(item);
  }
  return list;
}

export function renderEntityReviewCards(host, { document, signal, current, writable, operations, initial, expanded }) {
  const element = (tag, text) => {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    return node;
  };
  const button = (text, onClick) => {
    const control = element('button', text);
    control.type = 'button';
    control.addEventListener('click', onClick, { signal });
    return control;
  };
  const module = element('details');
  module.className = 'cc-module';
  module.dataset.entityReviewCards = 'true';
  const status = element('p');
  status.setAttribute('role', 'status');
  status.tabIndex = -1;
  const body = element('div');
  const request = async (method, input) => unwrap(await host.request(method, { schemaVersion: 1, ...input }));
  const show = text => { status.textContent = host.redact(text); };
  let epoch = 0;
  const active = view => current() && epoch === view;
  const key = id => 'entity-review:' + id;

  async function list(message) {
    if (!current()) return;
    const view = ++epoch;
    body.replaceChildren();
    show(message ?? 'Loading Entity reviews…');
    try {
      const result = await request(inbox, {});
      if (!active(view)) return;
      if (!Array.isArray(result?.items)) throw new Error();
      const rows = result.items.filter(item => Object.hasOwn(titles, item.kind) && typeof item.requestId === 'string');
      const ids = new Set(rows.map(item => item.requestId));
      // A committed answer with a lost reply may already be absent from the
      // pending list. Keep its exact retry available in this view lifetime.
      for (const operation of operations.values()) {
        if (operation.entityReview && !ids.has(operation.entityReview.requestId)) rows.push(operation.entityReview);
      }
      const items = element('ul');
      for (const [index, item] of rows.entries()) {
        const row = element('li');
        const open = button(operations.has(key(item.requestId)) ? 'Recover review answer'
          : item.publicationPending ? 'Recover Attention publication' : titles[item.kind],
          () => void openCard(item));
        open.setAttribute('aria-label', open.textContent + ' ' + (index + 1));
        row.append(open);
        items.append(row);
      }
      if (rows.length) body.append(items);
      show(message ?? (rows.length ? result.limited ? 'Showing the first 24 reviews.' : '' : 'No Entity reviews need a decision.'));
    } catch {
      if (active(view)) show('Entity reviews are unavailable.');
    }
  }

  async function openCard(item) {
    if (!current()) return;
    const view = ++epoch;
    const operation = operations.get(key(item.requestId));
    body.replaceChildren(button('Back to Entity reviews', () => void list()));
    show(operation ? 'The answer needs confirmation.' : 'Checking the original evidence…');
    status.focus();
    if (operation) {
      recovery(item, view);
      return;
    }
    try {
      const card = await request(inbox, { requestId: item.requestId, kind: item.kind });
      if (!active(view)) return;
      if (card.publication === 'pending' && (card.requestId ?? card.allocationId) === item.requestId
        && Number.isSafeInteger(card.requestRevision)) {
        show(card.state ? 'The saved decision is waiting for Attention to update.' : 'This review is waiting to be published in Attention.');
        if (writable()) {
          const repair = button('Recover Attention publication', async () => {
            if (!active(view) || !writable() || repair.disabled) return;
            repair.disabled = true;
            try {
              const result = await request(confirm, { action: 'recover-review-publication',
                kind: item.kind === 'allocation' ? 'allocation' : 'review', requestId: item.requestId,
                expectedRevision: card.requestRevision });
              if (!active(view)) return;
              if (result?.requestId !== item.requestId || result.requestRevision !== card.requestRevision
                || result.publication !== 'available') throw new Error();
              await openCard(item);
            } catch {
              if (!active(view)) return;
              repair.disabled = false;
              show('Attention publication could not be verified. Reopen the current review to try again.');
            }
          });
          body.append(repair);
        }
        return;
      }
      if (card.state) {
        show(card.state === 'deferred' ? 'This placement is deferred.' : 'This review has been answered.');
        return;
      }
      if (card.requestId !== item.requestId || (item.kind === 'allocation' ? card.action !== 'allocation-review'
        : card.action !== 'review-request' || card.plan?.selection?.action !== item.kind)) throw new Error();
      show('');
      renderCard(item, card, view);
    } catch {
      if (active(view)) show('The review changed or its original evidence is unavailable.');
    }
  }

  function recovery(item, view) {
    const actions = element('div');
    actions.className = 'cc-widget-actions';
    const check = button('Check answer outcome', () => void send(item, view, true));
    const retry = button('Retry the same answer', () => void send(item, view, false));
    retry.disabled = !writable();
    actions.append(check, retry);
    body.append(actions);
  }

  function renderCard(item, card, view) {
    const context = card.context ?? {};
    const name = entityReviewNames(context.members);
    const heading = element('h3', titles[item.kind]);
    const effects = item.kind === 'allocation' ? [card.effect] : card.plan.effects;
    body.append(heading);
    if (item.kind !== 'allocation' && item.kind !== 'preview-email-sender') {
      const { survivor, absorbed } = card.plan.selection;
      body.append(element('p', item.kind === 'preview-merge'
        ? 'Keep ' + name(survivor.entityId) + ' as the surviving Entity and combine its history with ' + name(absorbed.entityId) + '.'
        : 'Restore separate histories for ' + name(survivor.entityId) + ' and ' + name(absorbed.entityId) + '.'));
      if (card.plan.protectedDecisionIds.length) body.append(element('p', 'Protected corrections are included in this review.'));
    }
    body.append(entityReviewEvidence(document, effects, context.effects, name));
    const senderReview = item.kind === 'preview-email-sender';
    if (context.commitments?.length) {
      const related = element('ul');
      for (const work of context.commitments) {
        const row = element('li');
        row.append(element('span', [work.title, work.dueAt ?? work.dueDate].filter(Boolean).join(' · ')));
        if (senderReview && work.loopId === card.plan.selection.workId && work.revision === card.plan.selection.workRevision) {
          const region = element('div');
          const open = button('Open affected commitment', async () => {
            if (!active(view) || open.disabled) return;
            open.disabled = true;
            region.textContent = 'Opening the current commitment…';
            try {
              const { loop, evidence } = await request('command-center.v1.open-loops.get', { loopId: work.loopId });
              if (!active(view)) return;
              if (loop?.loopId !== work.loopId || loop.revision !== work.revision) throw new Error();
              const facts = [loop.state, loop.dueAt ?? loop.dueDate].filter(Boolean).join(' · ');
              const details = element('ul');
              for (const item of evidence ?? []) if (item.summary) details.append(element('li', item.summary));
              region.replaceChildren(element('h5', loop.title), element('p', facts), details);
            } catch {
              if (active(view)) region.textContent = 'The exact commitment changed or is unavailable.';
            } finally {
              if (active(view)) open.disabled = false;
            }
          });
          region.setAttribute('aria-live', 'polite');
          row.append(open, region);
        }
        related.append(row);
      }
      body.append(element('h4', 'Current commitments from this email'), related);
    }
    const selectingSender = senderReview && card.plan.selection.candidate === null;
    const original = senderReview ? element('div') : null;
    if (original) {
      body.append(original);
      const note = context.emailNote;
      const target = note?.observedRevision === card.plan.selection.email.noteRevision && exactTopicSourcePage({
        topicId: note.topicId, sourceReferenceId: note.referenceId, sourcePath: note.path, evidenceSourceVersion: note.observedRevision
      });
      if (target) body.append(button('Open retained email Note', () => { if (active(view)) host.navigation.openPage(target); }));
    }
    const originalEmail = senderReview && context.emailNote ? loadEmailEvidence(context.emailNote, card.plan.selection.email, original, view) : null;
    if (!writable()) return;
    const controls = element('fieldset');
    controls.className = 'cc-module';
    controls.append(element('legend', 'Review decision'));
    const choose = intent => {
      if (!active(view) || !writable() || operations.has(key(item.requestId))) return;
      controls.disabled = true;
      operations.set(key(item.requestId), { entityReview: item, intent: { schemaVersion: 1, ...intent, logicalOperationId: crypto.randomUUID() } });
      void send(item, view, false);
    };
    if (selectingSender) {
      const base = { action: 'answer-review', requestId: card.requestId, expectedRevision: card.requestRevision, planDigest: card.plan.planDigest };
      controls.append(button('Leave sender unresolved', () => choose({ ...base, decision: 'reject' })));
      void renderSenderChoice(controls, candidate => choose({ ...base, decision: 'approve', candidate }), originalEmail, view);
    } else if (item.kind !== 'allocation') {
      const approveLabel = item.kind === 'preview-email-sender' ? 'Confirm sender'
        : item.kind === 'preview-merge' ? 'Approve merge' : 'Approve separation';
      for (const [decision, label] of [['approve', approveLabel], ['reject', 'Reject review']]) {
        controls.append(button(label, () => choose({ action: 'answer-review', requestId: card.requestId, expectedRevision: card.requestRevision,
          planDigest: card.plan.planDigest, decision })));
      }
    } else {
      const base = { action: 'answer-allocation', requestId: card.requestId, expectedRequestRevision: card.requestRevision,
        allocationId: card.allocationId, expectedAllocationRevision: card.allocationRevision, target: card.effect.target };
      body.append(element('p', ({
        'missing-identity-evidence': 'The evidence does not establish which Entity this link belongs to.',
        'ambiguous-identity-evidence': 'The evidence supports more than one Entity.',
        'protected-identity': 'An existing identity decision affects this placement.'
      })[card.effect.reason]));
      const select = element('select');
      select.setAttribute('aria-label', 'Choose an Entity');
      select.append(new Option('Choose an Entity', ''));
      for (const id of card.effect.candidateEntityIds) select.append(new Option(name(id), id));
      const place = button('Confirm placement', () => {
        if (card.effect.candidateEntityIds.includes(select.value)) choose({ ...base, decision: 'allocate', entityId: select.value });
      });
      place.disabled = true;
      select.addEventListener('change', () => { place.disabled = !select.value; }, { signal });
      const date = element('input');
      date.type = 'datetime-local';
      const label = element('label', 'Review again at ');
      label.append(date);
      const defer = button('Defer placement', () => {
        const timestamp = Date.parse(date.value);
        if (!(timestamp > Date.now())) show('Choose a future review time.');
        else choose({ ...base, decision: 'defer', reviewAt: new Date(timestamp).toISOString() });
      });
      controls.append(select, place, label, defer);
    }
    body.append(controls);
  }

  async function loadEmailEvidence(note, evidence, region, view) {
    try {
      const review = await request('command-center.v1.entity-history.email.review', { ...note, includeOriginal: true });
      if (!active(view)) return;
      if (!Object.keys(evidence).every(key => review.evidence?.[key] === evidence[key])) throw new Error();
      if (review.original?.status === 'available') {
        const details = element('details');
        const original = review.original;
        details.append(element('summary', original.subject || 'Original Outlook email'));
        if (original.sender) details.append(element('p', 'From ' + [original.sender.label, original.sender.address].filter(Boolean).join(' · ')));
        const text = element('pre', original.text);
        text.style.whiteSpace = 'pre-wrap';
        details.append(text);
        region.replaceChildren(details);
      } else {
        region.textContent = 'The original Outlook email is unavailable.';
      }
      return review.senderSuggestion;
    } catch {
      if (active(view)) region.textContent = 'The original Outlook email is unavailable.';
    }
  }

  async function renderSenderChoice(controls, approve, originalEmail, view) {
    try {
      const { entities, entityListTruncated } = await request('command-center.v1.entity-history.list', {});
      if (!active(view) || controls.disabled) return;
      const eligible = item => item.entityId && Number.isSafeInteger(item.entityRevision)
        && Number.isSafeInteger(item.reviewTopology?.revision) && !item.reviewTopology.merged;
      const choices = entities.filter(eligible);
      const name = entityReviewNames(choices);
      const select = element('select');
      const option = (label, value) => Object.assign(element('option', label), { value });
      select.append(option('Choose a confirmed Entity', ''));
      for (const item of choices) select.append(option(name(item.entityId), item.entityId));
      const label = element('label', 'Email sender ');
      label.append(select);
      const search = createEntitySourceSearch({ document, signal, select, entities: choices, truncated: entityListTruncated,
        request, current: () => active(view) && !controls.disabled, label: 'Find confirmed email sender', eligible });
      const confirm = button('Confirm sender', () => {
        const chosen = search.find();
        if (chosen) approve({ entityId: chosen.entityId, entityRevision: chosen.entityRevision, topologyRevision: chosen.reviewTopology.revision });
      });
      confirm.disabled = true;
      let edited = false;
      select.addEventListener('change', () => { edited = true; confirm.disabled = !search.find(); }, { signal });
      controls.prepend(label, ...(search.panel ? [search.panel] : []), confirm);
      const suggestion = await originalEmail;
      if (!active(view) || controls.disabled || edited || !choices.some(item =>
        item.entityId === suggestion?.entityId && item.entityRevision === suggestion.entityRevision)) return;
      select.value = suggestion.entityId;
      confirm.disabled = false;
      label.before(element('p', 'Suggested from a confirmed email address. Review before linking.'));
    } catch {
      if (active(view) && !controls.disabled) controls.prepend(element('p', 'Confirmed Entities are unavailable. Reopen the review to try again.'));
    }
  }

  async function send(item, view, reconcileOnly) {
    const operation = operations.get(key(item.requestId));
    if (!active(view) || !operation || operation.busy || (!reconcileOnly && !writable())) return;
    operation.busy = true;
    const { intent } = operation;
    body.setAttribute('aria-busy', 'true');
    show(reconcileOnly ? 'Checking the saved answer…' : 'Submitting the reviewed answer…');
    let timeout;
    try {
      const kind = item.kind === 'allocation' ? 'allocation' : 'review';
      const expiry = new Promise((_, reject) => {
        timeout = setTimeout(() => reject(new Error('Review response timed out.')), 30_000);
      });
      const response = reconcileOnly ? request('command-center.v1.entity-identity.' + kind + '.reconcile', { originalIntent: intent })
        : request(confirm, intent);
      const received = await Promise.race([expiry, response]);
      const output = reconcileOnly ? received?.receipt : received;
      if (!active(view)) return;
      if (output?.logicalOperationId !== intent.logicalOperationId || output.decision !== intent.decision
        || (output.allocationId ?? output.requestId) !== item.requestId
        || intent.candidate && Object.keys(intent.candidate).some(key => output.candidate?.[key] !== intent.candidate[key])) {
        throw new Error('Unconfirmed answer');
      }
      operations.delete(key(item.requestId));
      const listView = epoch + 1;
      await list(intent.decision === 'defer' ? 'Placement deferred.' : 'Review answer saved.');
      if (reconcileOnly && active(listView) && module.open) body.append(button('Open saved review', () => void openCard(item)));
      if (current() && module.open) status.focus();
    } catch (error) {
      if (!active(view)) return;
      if (['invalid-request', 'conflict', 'intent-mismatch'].includes(error?.code)) {
        operations.delete(key(item.requestId));
        await list('The review changed or the answer is ineligible. Open the current review before trying again.');
      } else {
        show('The answer is unconfirmed. Check its outcome or retry the same answer.');
        body.replaceChildren(button('Back to Entity reviews', () => void list()));
        recovery(item, view);
      }
      status.focus();
    } finally {
      clearTimeout(timeout);
      operation.busy = false;
      if (current()) body.removeAttribute('aria-busy');
    }
  }

  module.append(element('summary', 'Entity reviews'), status, body);
  let opening = initial;
  module.open = Boolean(opening || expanded);
  module.addEventListener('toggle', () => {
    if (!module.open) { epoch++; return; }
    if (opening) {
      const item = opening;
      opening = undefined;
      void openCard(item);
    } else void list();
  }, { signal });
  return module;
}
