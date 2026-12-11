import { entityReviewEvidence, entityReviewNames } from './entity-review-cards.mjs';
import { createEntitySourceSearch } from './entity-source-search.mjs';

const previewMethod = 'command-center.v1.entity-identity.review.preview';
const confirmMethod = 'command-center.v1.entity-identity.confirm';
const reconcileMethod = 'command-center.v1.entity-identity.review.reconcile';

const reference = entity => entity && ({ entityId: entity.entityId, entityRevision: entity.entityRevision,
  topologyRevision: entity.reviewTopology.revision });
const sameMember = (left, right) => left?.entityId === right.entityId && left.entityRevision === right.entityRevision
  && left.topologyRevision === right.topologyRevision;

export function createEntityReviewComposer({ document, entities, entityId, resolution, catalogueLimited, signal, current, request, openReview }) {
  const entity = entities.find(choice => choice.entityId === entityId && choice.reviewTopology);
  if (!entity) return null;
  const separating = Boolean(resolution);
  const survivor = separating ? resolution.members?.survivor
    ?? reference(entities.find(choice => choice.entityId === resolution.survivorEntityId && choice.reviewTopology?.merged)) : reference(entity);
  const absorbed = separating && (resolution.members?.absorbed
    ?? reference(entities.find(choice => choice.entityId === resolution.absorbedEntityId && choice.reviewTopology?.merged)));
  if (separating ? !survivor || !absorbed : entity.reviewTopology.merged) return null;
  const eligible = choice => choice.entityId && choice.entityId !== entityId && choice.reviewTopology
    && Number.isSafeInteger(choice.reviewTopology.revision) && !choice.reviewTopology.merged;
  const choices = separating ? [] : entities.filter(choice => choice.kind === entity.kind && eligible(choice));
  if (!separating && !choices.length && !catalogueLimited) return null;
  const action = separating ? 'preview-separation' : 'preview-merge';
  const name = entityReviewNames(entities.filter(choice => choice.entityId));
  const element = (tag, value) => {
    const node = document.createElement(tag);
    if (value !== undefined) node.textContent = value;
    return node;
  };
  const button = (label, callback) => {
    const node = element('button', label);
    node.type = 'button';
    node.addEventListener('click', callback, { signal });
    return node;
  };
  const allowed = () => !signal.aborted && current();
  const panel = element('details');
  const status = element('p');
  status.setAttribute('role', 'status');
  status.tabIndex = -1;
  const controls = element('fieldset');
  const result = element('section');
  result.setAttribute('aria-label', 'Proposed Entity review');
  const other = element('select');
  const empty = element('option', 'Choose an Entity');
  empty.value = '';
  other.append(empty);
  for (const choice of choices) {
    const option = element('option', name(choice.entityId));
    option.value = choice.entityId;
    other.append(option);
  }
  const label = element('label', 'Entity to combine with ' + name(entityId) + ' ');
  label.append(other);
  if (!separating) controls.append(label);
  const inspect = button(separating ? 'Preview separation' : 'Preview merge', () => void load());
  inspect.disabled = !separating;
  controls.append(inspect);
  let pending;
  let busy = false;
  let view = 0;
  const search = createEntitySourceSearch({ document, signal, select: other, entities: choices,
    truncated: !separating && catalogueLimited, request: (method, params) => request(method, { schemaVersion: 1, ...params }),
    current: () => allowed() && !pending && !busy, label: 'Find confirmed Entity to merge', kind: entity.kind, eligible });
  if (search.panel) controls.prepend(search.panel);

  function open(requestId) {
    if (openReview) result.append(button('Open review in Attention', () => {
      if (allowed()) openReview({ requestId, kind: action });
    }));
  }
  async function submit(reconcileOnly) {
    if (!allowed() || !pending || busy) return;
    busy = true;
    const intent = pending;
    result.setAttribute('aria-busy', 'true');
    status.textContent = reconcileOnly ? 'Checking the saved review request…' : 'Sending the exact plan to Attention…';
    try {
      const receipt = reconcileOnly ? (await request(reconcileMethod, { schemaVersion: 1, originalIntent: intent }))?.receipt
        : await request(confirmMethod, intent);
      if (!allowed()) return;
      if (receipt?.logicalOperationId !== intent.logicalOperationId || receipt?.planDigest !== intent.planDigest
        || !receipt.requestId || !Number.isSafeInteger(receipt.requestRevision)) throw new Error('Review receipt unavailable');
      pending = undefined;
      controls.disabled = false;
      status.textContent = 'Review sent to Attention.';
      result.replaceChildren();
      open(receipt.requestId);
    } catch (error) {
      if (!allowed()) return;
      result.replaceChildren();
      if (['conflict', 'invalid-request', 'intent-mismatch'].includes(error?.code)) {
        pending = undefined;
        controls.disabled = false;
        status.textContent = 'The review changed. Preview the current plan before sending it again.';
      } else {
        status.textContent = 'The request outcome is unconfirmed.';
        result.append(button('Check request outcome', () => void submit(true)), button('Retry the same request', () => void submit(false)));
      }
    } finally {
      busy = false;
      result.removeAttribute('aria-busy');
      if (allowed()) status.focus();
    }
  }
  async function load() {
    const second = separating ? absorbed : reference(search.find());
    if (!allowed() || pending || !second) return;
    const selection = { schemaVersion: 1, action, survivor, absorbed: second,
      ...(separating ? { mergeId: resolution.mergeId, mergeRevision: resolution.mergeRevision } : {}) };
    const generation = ++view;
    result.replaceChildren();
    status.textContent = 'Checking the original evidence…';
    try {
      const response = await request(previewMethod, selection);
      if (!allowed() || generation !== view) return;
      const { plan, context, pending: previous } = response;
      const actual = plan?.selection;
      if (actual?.schemaVersion !== 1 || actual.action !== selection.action || actual.mergeId !== selection.mergeId
        || actual.mergeRevision !== selection.mergeRevision || !sameMember(actual.survivor, selection.survivor)
        || !sameMember(actual.absorbed, selection.absorbed) || typeof plan.planDigest !== 'string'
        || !Array.isArray(plan.effects) || !Array.isArray(plan.protectedDecisionIds)) throw new Error('Review preview unavailable');
      const describe = entityReviewNames(response.members);
      status.textContent = 'Review the proposed changes.';
      result.append(element('p', separating
        ? 'Restore separate histories for ' + describe(survivor.entityId) + ' and ' + describe(second.entityId) + '.'
        : 'Keep ' + describe(survivor.entityId) + ' as the surviving Entity.'));
      if (plan.protectedDecisionIds.length) result.append(element('p', 'Protected corrections are included in this review.'));
      result.append(entityReviewEvidence(document, plan.effects, context?.effects, describe));
      if (previous?.planDigest === plan.planDigest) {
        result.append(element('p', 'This plan is already awaiting a decision.'));
        open(previous.requestId);
      } else {
        const send = button(previous ? 'Update review in Attention' : 'Send to Attention', () => {
          if (!allowed() || pending || generation !== view) return;
          pending = { schemaVersion: 1, action: 'request-review', logicalOperationId: crypto.randomUUID(),
            selection: plan.selection, planDigest: plan.planDigest, expectedRequestId: previous?.requestId ?? null,
            expectedRequestRevision: previous?.requestRevision ?? null };
          controls.disabled = true;
          send.disabled = true;
          void submit(false);
        });
        result.append(send);
      }
    } catch {
      if (allowed() && generation === view) status.textContent = 'The current plan is unavailable. Refresh history or choose another Entity.';
    }
  }
  other.addEventListener('change', () => {
    view++;
    inspect.disabled = !other.value;
    result.replaceChildren();
    status.textContent = '';
  }, { signal });
  panel.append(element('summary', separating ? 'Review separation' : 'Review a merge'), controls, status, result);
  return panel;
}
