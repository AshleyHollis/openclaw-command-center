import { renderSelectedCapture } from './selected-capture.mjs';
import { attentionStyles } from './attention-styles.mjs';
import { validatedOutlookWebLink } from './outlook-web-link.mjs';
import { validateSourceLink } from './shared-selection.mjs';
import { renderBillActionCards } from './bill-action-cards.mjs';
import { intakeCoverageView, renderIntakeCoverage } from './intake-coverage.mjs';
import { createIntakeReview } from './intake-review.mjs';
import { exactTopicSourcePage, readTopicPages } from './topic-source-navigation.mjs';
import { readTopicAttention, topicAttentionLabel } from './topic-overview.mjs';

const text = (value) => typeof value === 'string' ? value : JSON.stringify(value ?? null);
const nonBlank = (value) => typeof value === 'string' && value.trim().length > 0;
const unwrap = (response) => response?.result ?? response;
const privateAlertRecord = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

/** One exact notification destination, using the existing authenticated Attention owner. */
export function mountAttentionPage(container, context, operations = new Map(), pageMode = 'dashboard', { mountTitle, mountActivity, mountCoverage, mountIntakeRows, mountPlannerLanes, mountAttentionReviews } = {}, intakeResumes = new Map()) {
  const host = context.host;
  const document = container.ownerDocument;
  // Native host mount roots use display:contents and cannot be size containers.
  // Own the page box so our existing container queries see the actual pane.
  const mountRoot = container;
  container = document.createElement('div');
  mountRoot.replaceChildren(container);
  const lifetime = new AbortController();
  const signal = AbortSignal.any([context.signal, host.signal, lifetime.signal]);
  let presented = context.presented;
  let recordId = context.props.notificationRecord;
  let attentionRecordId = context.props.attentionRecord;
  let billActionLoopId = context.props.billAction;
  const billTarget = () => billActionLoopId !== undefined ||
    (typeof recordId === 'string' && privateAlertRecord.test(recordId));
  let topicAttentionEpisode = context.props.topicAttentionEpisode;
  let topicFilter = context.props.topicId;
  let appointmentLoopId = context.props.appointment;
  let supplierRequestLoopId = context.props.supplierRequest;
  let plannerItem = context.props.plannerItem;
  let generation = 0;
  let selected;
  let planWorkspace;
  // The host retires context.signal on view/connection replacement. This map
  // belongs only to that verified mount lifetime; it is never handed to a remount.
  const drafts = new Map();
  const draftNotices = new Set();
  // Bound only this mount's wait for a decision/clarification acknowledgement.
  // Timeout does not cancel the write or discard its immutable recovery intent.
  const responseWaiters = new Set();
  const retireResponseWaiters = () => { for (const cancel of [...responseWaiters]) cancel(); };
  const requestSubmittedMutation = operation => {
    if (!['command-center.v1.open-loops.decide', 'command-center.v1.open-loops.clarify', 'command-center.v1.intake-resume.apply'].includes(operation.method)) return host.request(operation.method, operation.params);
    return new Promise((resolve, reject) => {
      let settled = false; let timer;
      const settle = (complete, value) => {
        if (settled) return;
        settled = true; clearTimeout(timer); responseWaiters.delete(cancel); complete(value);
      };
      const cancel = () => settle(reject, new DOMException('The verified Attention wait ended.', 'AbortError'));
      if (signal.aborted) { cancel(); return; }
      responseWaiters.add(cancel);
      timer = setTimeout(() => settle(reject, new Error('The action outcome is unknown. Retry the unchanged action to reconcile the same operation.')), 30_000);
      // Both handlers stay attached after timeout/retirement. Late replies do
      // not change UI or recovery state; an explicit unchanged retry reconciles
      // with the owner, then the existing load reads its authoritative state.
      try { Promise.resolve(host.request(operation.method, operation.params)).then(value => settle(resolve, value), error => settle(reject, error)); }
      catch (error) { settle(reject, error); }
    });
  };
  let authorizedTopics = new Set();
  // Retain only how much inventory the user opened, never private card snapshots.
  let inventoryPageCount = 0;
  const draftSlot = (card, kind) => JSON.stringify(['open-loop', card.loopId, kind]);
  const draftKey = (card, kind) => JSON.stringify(['open-loop', card.loopId, card.revision, kind]);
  const draftBinding = card => card.topicId ?? null;
  const draftAuthorized = card => draftBinding(card) === null || authorizedTopics.has(card.topicId);
  const clearDrafts = () => { drafts.clear(); draftNotices.clear(); authorizedTopics.clear(); inventoryPageCount = 0; transientUiState.disclosures.clear(); transientUiState.focusKey = null; transientUiState.selection = null; transientUiState.focusLoopId = null; };
  const transientUiState = { disclosures: new Set(), focusKey: null, scrollTop: 0, windowScrollY: 0, laneScroll: new Map(), planner: { search: '', topic: topicFilter ?? '', state: '', importance: '', view: 'board' } };
  const quickCaptureKey = 'command-center.quick-capture.v1';
  const emptyQuickCaptureDraft = () => ({ kind: 'task', topicId: '', title: '' });
  const readQuickCaptureState = () => {
    try {
      const value = JSON.parse(localStorage.getItem(quickCaptureKey) ?? 'null');
      const draft = value?.draft;
      const operation = value?.operation;
      const validDraft = draft && ['task', 'idea', 'note'].includes(draft.kind) && typeof draft.topicId === 'string' && typeof draft.title === 'string' && draft.title.length <= 300;
      const params = operation?.params;
      const captureOperation = operation?.method === 'command-center.v1.open-loops.capture' && typeof params.captureId === 'string' && typeof params.capturedAt === 'string' && ['task', 'idea'].includes(params.captureKind) && typeof params.title === 'string';
      const noteOperation = operation?.method === 'command-center.v1.notes.create' && typeof params.referenceId === 'string' && typeof params.path === 'string' && typeof params.text === 'string';
      const validOperation = operation && typeof operation.draftKey === 'string' && params?.schemaVersion === 1 && typeof params.logicalOperationId === 'string' && typeof params.topicId === 'string' && (captureOperation || noteOperation);
      return { draft: validDraft ? draft : emptyQuickCaptureDraft(), operation: validOperation ? operation : undefined };
    } catch { return { draft: emptyQuickCaptureDraft(), operation: undefined }; }
  };
  const initialQuickCapture = readQuickCaptureState();
  let quickCaptureDraft = initialQuickCapture.draft;
  let quickCaptureOperation = initialQuickCapture.operation;
  const saveQuickCaptureState = () => {
    try { localStorage.setItem(quickCaptureKey, JSON.stringify({ draft: quickCaptureDraft, ...(quickCaptureOperation ? { operation: quickCaptureOperation } : {}) })); }
    catch { /* retry identity remains available for this mounted plugin lifetime */ }
  };
  const preferenceKey = 'command-center.dashboard.preferences.v1';
  const defaultSectionOrder = ['briefings', 'topic', 'coverage', 'upcoming', 'waiting', 'review', 'someday', 'activity'];
  const readDashboardPreferences = () => {
    try {
      const value = JSON.parse(localStorage.getItem(preferenceKey) ?? 'null');
      const rightOrder = Array.isArray(value?.rightOrder) ? [...new Set(value.rightOrder.filter(key => defaultSectionOrder.includes(key))), ...defaultSectionOrder.filter(key => !value.rightOrder.includes(key))] : defaultSectionOrder;
      return { rightOrder, hidden: Array.isArray(value?.hidden) ? value.hidden.filter(key => defaultSectionOrder.includes(key)) : [], pinnedTopicId: nonBlank(value?.pinnedTopicId) ? value.pinnedTopicId : null };
    } catch { return { rightOrder: defaultSectionOrder, hidden: [], pinnedTopicId: null }; }
  };
  let dashboardPreferences = readDashboardPreferences();
  const saveDashboardPreferences = () => { try { localStorage.setItem(preferenceKey, JSON.stringify(dashboardPreferences)); } catch { /* browser storage may be unavailable */ } };
  const element = (tag, value) => { const node = document.createElement(tag); if (value) node.textContent = value; return node; };
  const titleGroup = element('div'); titleGroup.className = 'cc-title-group';
  const title = pageMode === 'planner'
    ? { eyebrow: 'Plan and review', heading: 'Planner', subtitle: 'See every commitment without crowding today.' }
    : { eyebrow: 'Your daily workspace', heading: 'Command Center', subtitle: 'Act on what matters now, then use your dashboards for context.' };
  const disposeTitle = mountTitle?.(titleGroup, title);
  if (!mountTitle) {
    const eyebrow = element('p', title.eyebrow); eyebrow.className = 'cc-eyebrow';
    const subtitle = element('p', title.subtitle); subtitle.className = 'cc-subtitle';
    titleGroup.append(eyebrow, element('h1', title.heading), subtitle);
  }
  const status = element('p'); status.className = 'cc-status'; status.setAttribute('role', 'status'); status.tabIndex = -1;
  const refresh = element('button', pageMode === 'planner' ? 'Refresh Planner' : 'Refresh Dashboard'); refresh.type = 'button';
  const topics = element('button', 'All Topics'); topics.type = 'button';
  const switchView = element('button', pageMode === 'planner' ? 'Open Dashboard' : 'Open Planner'); switchView.type = 'button';
  const intake = element('details'); intake.dataset.selectedDocumentIntake = 'true'; intake.append(element('summary', 'Import one selected document'));
  const content = element('section'); content.setAttribute('aria-label', 'Attention items'); content.style.overflowWrap = 'anywhere';
  const style = element('style');
  style.textContent = attentionStyles;
  const backToTopic = element('button', 'Back to Topic overview'); backToTopic.type = 'button'; backToTopic.hidden = true;
  const toolbar = element('div'); toolbar.className = 'cc-toolbar'; toolbar.append(backToTopic, topics, switchView, intake, refresh);
  const pageHeader = element('header'); pageHeader.className = 'cc-page-head'; pageHeader.append(titleGroup, toolbar);
  container.classList.add('cc-command-center-page');
  container.replaceChildren(style, pageHeader, status, content);
  const readable = () => host.connection.connected && host.connection.canRead;
  const current = (pending) => !signal.aborted && presented && readable() && pending === generation;
  backToTopic.addEventListener('click', () => {
    if (!signal.aborted && presented && !backToTopic.hidden) host.navigation.openPage({ id: 'topic', params: { topicId: topicFilter, returnTo: 'needs-you' } });
  }, { signal });
  const writable = () => !signal.aborted && presented && readable() && host.connection.canWrite;
  const report = (message) => { status.textContent = host.redact(message); };
  const setBusy = (busy) => { content.setAttribute('aria-busy', String(busy)); refresh.disabled = busy; };
  const disclosureKey = node => {
    const owner = node.closest('[data-open-loop-id],[data-workspace-loop-id]');
    const identity = owner?.dataset.openLoopId ?? owner?.dataset.workspaceLoopId ?? '';
    const named = node.dataset.workspaceSection ?? node.dataset.openLoopGroup ?? node.dataset.dashboardSection ?? Object.keys(node.dataset).sort().find(key => node.dataset[key] === 'true') ?? '';
    return `${identity}|${named}|${node.querySelector(':scope > summary')?.textContent ?? ''}`;
  };
  const focusKey = node => {
    if (!node || !container.contains(node)) return null;
    if (node.dataset.focusIdentity) return node.dataset.focusIdentity;
    const owner = node.closest('[data-open-loop-id],[data-workspace-loop-id]');
    const identity = owner?.dataset.openLoopId ?? owner?.dataset.workspaceLoopId ?? '';
    const actionView = owner?.dataset.workspaceLoopId && node.closest('.cc-card-actions')?.dataset.workspaceSection;
    return `${identity}|${actionView || ''}|${node.getAttribute('aria-label') ?? node.closest('label')?.firstChild?.textContent?.trim() ?? ''}|${node.name ?? ''}|${node.textContent?.trim() ?? ''}`;
  };
  const captureTransientUiState = () => {
    transientUiState.disclosures = new Set([...content.querySelectorAll('details[open]')].map(disclosureKey));
    transientUiState.scrollTop = container.scrollTop;
    transientUiState.windowScrollY = document.defaultView?.scrollY ?? 0;
    transientUiState.laneScroll = new Map([...content.querySelectorAll('[data-board-lane]')].map(node => [node.dataset.boardLane, node.scrollTop]));
    transientUiState.boardScrollLeft = content.querySelector('.cc-planner-board')?.scrollLeft ?? 0;
    transientUiState.focusKey = focusKey(document.activeElement);
    const active = document.activeElement;
    transientUiState.selection = active && typeof active.selectionStart === 'number'
      ? [active.selectionStart, active.selectionEnd, active.selectionDirection] : null;
    const owner = active?.closest('[data-open-loop-id],[data-workspace-loop-id]');
    transientUiState.focusLoopId = owner?.dataset.openLoopId ?? owner?.dataset.workspaceLoopId;
    transientUiState.visibleOrder = [...new Set([...content.querySelectorAll('[data-open-loop-id],[data-workspace-loop-id]')].filter(node => node.getClientRects().length && !node.closest('[hidden]')).map(node => node.dataset.openLoopId ?? node.dataset.workspaceLoopId))];
    transientUiState.parentScroll = [];
    for (let parent = container.parentElement; parent; parent = parent.parentElement) transientUiState.parentScroll.push([parent, parent.scrollTop, parent.scrollLeft]);
  };
  const restoreTransientUiState = (removedLoopId) => {
    for (const node of content.querySelectorAll('details')) if (transientUiState.disclosures.has(disclosureKey(node))) node.open = true;
    for (const node of content.querySelectorAll('[data-board-lane]')) node.scrollTop = transientUiState.laneScroll.get(node.dataset.boardLane) ?? 0;
    const board = content.querySelector('.cc-planner-board'); if (board) board.scrollLeft = transientUiState.boardScrollLeft ?? 0;
    container.scrollTop = transientUiState.scrollTop;
    document.defaultView?.scrollTo?.({ top: transientUiState.windowScrollY, behavior: 'auto' });
    for (const [node, top, left] of transientUiState.parentScroll ?? []) if (node.isConnected) { node.scrollTop = top; node.scrollLeft = left; }
    // A newer choice in the toolbar or another host pane wins over restoration.
    if (document.activeElement !== document.body && !content.contains(document.activeElement)) return;
    const controls = [...content.querySelectorAll('button,input,select,textarea,summary,a[href],[tabindex]')];
    const usable = node => !node.disabled && node.getClientRects().length && !node.closest('[hidden]');
    const exact = transientUiState.focusKey && controls.find(node => focusKey(node) === transientUiState.focusKey && usable(node));
    if (exact) {
      exact.focus({ preventScroll: true });
      if (transientUiState.selection && typeof exact.setSelectionRange === 'function') {
        try { exact.setSelectionRange(...transientUiState.selection); } catch { /* non-text inputs do not expose a caret */ }
      }
    } else if (removedLoopId && transientUiState.focusLoopId === removedLoopId) {
      const order = transientUiState.visibleOrder ?? []; const index = order.indexOf(removedLoopId);
      const neighbors = [...order.slice(index + 1), ...order.slice(0, index).reverse()];
      let target;
      for (const id of neighbors) {
        const row = [...content.querySelectorAll('[data-open-loop-id],[data-workspace-loop-id]')].find(node => (node.dataset.openLoopId ?? node.dataset.workspaceLoopId) === id && usable(node));
        target = row && [...row.querySelectorAll('button,summary,input,select,textarea,a[href]')].find(usable);
        if (target) break;
      }
      (target ?? content.querySelector('[data-attention-empty]'))?.focus({ preventScroll: true });
    }
  };

  function validateDrafts(dashboard, inventoryPages = []) {
    authorizedTopics = new Set((dashboard.topics ?? []).map(topic => topic.topicId));
    const loops = new Map();
    const visit = value => {
      if (!value || typeof value !== 'object') return;
      if (nonBlank(value.loopId) && Number.isSafeInteger(value.revision)) {
        const prior = loops.get(value.loopId);
        loops.set(value.loopId, loops.has(value.loopId) && (!prior || prior.revision !== value.revision || draftBinding(prior) !== draftBinding(value)) ? null : value);
      }
      else for (const item of Object.values(value)) visit(item);
    };
    visit(dashboard.openLoops);
    visit((dashboard.billActions?.rows ?? []).filter(row => row.native?.status === 'todo').map(row => ({ ...row, revision: row.native.updatedAt })));
    for (const page of inventoryPages) visit(page.loops);
    for (const slot of draftNotices) { const card = loops.get(JSON.parse(slot)[1]); if (!card || !draftAuthorized(card)) draftNotices.delete(slot); }
    for (const [key, draft] of drafts) {
      const card = loops.get(draft.loopId);
      if (!card || !draftAuthorized(card) || ['resolved', 'cancelled'].includes(card.state)) { drafts.delete(key); draftNotices.delete(draft.slot); }
      else if (card.revision !== draft.revision || draftBinding(card) !== draft.topicId) { drafts.delete(key); draftNotices.add(draft.slot); }
    }
  }

  function bindDraft(form, card, kind, fields, pending, update = () => {}) {
    const key = draftKey(card, kind); const slot = draftSlot(card, kind);
    const defaults = Object.fromEntries(Object.entries(fields).map(([name, node]) => [name, node.type === 'checkbox' ? node.checked : node.value]));
    const apply = values => { for (const [name, node] of Object.entries(fields)) { if (node.type === 'checkbox') node.checked = values[name]; else node.value = values[name]; } update(); };
    form.dataset.draftKey = key;
    for (const [name, node] of Object.entries(fields)) node.dataset.focusIdentity = `${key}:${form.dataset.focusProjection}:${name}`;
    const saved = drafts.get(key);
    if (saved && saved.topicId === draftBinding(card) && draftAuthorized(card)) apply(saved.values);
    let notice;
    if (draftNotices.has(slot)) { notice = element('p', 'This item changed. Review the current source evidence and re-enter your draft.'); notice.dataset.draftReviewRequired = 'true'; form.prepend(notice); }
    const retain = () => {
      if (!current(pending) || !writable() || !draftAuthorized(card)) return;
      const values = Object.fromEntries(Object.entries(fields).map(([name, node]) => [name, node.type === 'checkbox' ? node.checked : node.value]));
      drafts.set(key, { slot, loopId: card.loopId, revision: card.revision, topicId: draftBinding(card), values });
      for (const peer of content.querySelectorAll('form[data-draft-key]')) if (peer !== form && peer.dataset.draftKey === key) peer.dispatchEvent(new CustomEvent('draft-sync', { detail: values }));
    };
    form.addEventListener('input', retain, { signal }); form.addEventListener('change', retain, { signal });
    form.addEventListener('draft-sync', event => apply(event.detail), { signal });
    const discard = element('button', 'Discard unsent draft'); discard.type = 'button';
    discard.addEventListener('click', () => { if (!current(pending)) return; drafts.delete(key); draftNotices.delete(slot); apply(defaults); notice?.remove();
      for (const peer of content.querySelectorAll('form[data-draft-key]')) if (peer !== form && peer.dataset.draftKey === key) peer.dispatchEvent(new CustomEvent('draft-sync', { detail: defaults }));
    }, { signal }); form.append(discard);
  }

  const formatInstant = value => {
    if (!nonBlank(value) || Number.isNaN(Date.parse(value))) return value;
    return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(value));
  };
  const formatDue = value => nonBlank(value?.dueDate)
    ? `${value.dueDate} (${value.dueTimeZone}, calendar date)`
    : nonBlank(value?.dueAt) ? formatInstant(value.dueAt) : null;

  function renderEvidence(disclosure, detail) {
    disclosure.replaceChildren(element('summary', 'Source evidence'));
    const loop = detail?.loop;
    const interpretation = detail?.interpretation;
    const followUp = detail?.followUp;
    const supportingNote = detail?.supportingNote;
    if (nonBlank(loop?.attention?.pendingClarificationId)) {
      const wording = interpretation?.status === 'review-required'
        ? 'Your clarification was reviewed, but it did not support one safe action. Choose an explicit action or clarify this item again.'
        : interpretation?.status === 'processing-failed'
          ? 'Your clarification is saved, but automatic processing failed. The existing obligation remains unchanged; you can review it or clarify again.'
        : interpretation?.status === 'proposal-saved'
          ? 'An interpretation is saved; applying it is still pending. No payment or completion is claimed yet.'
          : 'Your exact clarification is saved for this item. Interpretation is pending; no payment, completion or broader rule was inferred.';
      disclosure.append(element('p', wording));
      disclosure.append(element('p', `Previously accepted details${formatDue(loop) ? `, including the ${formatDue(loop)} due time,` : ''} remain in place. An existing Reminder may still run until you make a specific correction.`));
    }
    if (followUp) {
      const wording = {
        pending: 'Decision saved. Reminder follow-up is still pending.',
        completed: 'Decision saved. Reminder follow-up is complete.',
        unknown: 'Decision saved. The Reminder outcome is uncertain and needs reconciliation.',
        conflict: 'Decision saved. Reminder follow-up conflicts with the current schedule.',
        blocked: 'Decision saved. Reminder follow-up needs more information before scheduling.',
        unavailable: 'Decision saved. Reminder scheduling is currently unavailable.'
      };
      const priorWording = {
        pending: followUp.recoverable
          ? 'An earlier Reminder effect is unresolved and may still finish. Resume its exact saved follow-up to check the outcome before a new correction.'
          : 'An earlier Reminder effect is unresolved and may still finish. Check its outcome before a new correction; it is not queued for retry from this clarification.',
        unknown: followUp.recoverable
          ? 'An earlier Reminder outcome is unknown. Resume its exact saved follow-up to reconcile the schedule before a new correction.'
          : 'An earlier Reminder outcome is unknown. Check the exact schedule before a new correction; it cannot be resumed from this clarification.'
      };
      disclosure.append(element('p', followUp.priorDecision && priorWording[followUp.status]
        ? priorWording[followUp.status]
        : `${followUp.priorDecision ? 'Earlier decision: ' : ''}${wording[followUp.status] ?? 'Decision saved. Follow-up status is unavailable.'}`));
      if (supportingNote) {
        const noteWording = {
          pending: 'Supporting Note update is pending.',
          completed: 'The supporting Note recorded this decision.',
          unknown: 'The supporting Note update outcome is uncertain.',
          conflict: 'The supporting Note changed; review it before recording this decision there.',
          unavailable: 'The supporting Note update is unavailable; your decision remains saved.'
        };
        const priorNoteWording = {
          pending: 'An earlier supporting Note update is unresolved and may still finish. Check the exact Note before a new correction; it is not queued for retry from this clarification.',
          unknown: 'An earlier supporting Note outcome is unknown. Check the exact Note before a new correction; it cannot be resumed from this clarification.'
        };
        disclosure.append(element('p', supportingNote.priorDecision && priorNoteWording[supportingNote.status]
          ? priorNoteWording[supportingNote.status]
          : `${supportingNote.priorDecision ? 'Earlier decision: ' : ''}${noteWording[supportingNote.status] ?? 'Supporting Note status is unavailable.'}`));
      }
      if ((!followUp.priorDecision || followUp.recoverable)
        && (['pending', 'unknown'].includes(followUp.status)
          || !followUp.priorDecision && ['pending', 'unknown', 'unavailable'].includes(supportingNote?.status))
        && nonBlank(followUp.logicalOperationId)) {
        const resume = element('button', 'Resume saved follow-up'); resume.type = 'button';
        resume.addEventListener('click', async () => {
          if (!writable() || resume.disabled) return;
          resume.disabled = true;
          try {
            await host.request('command-center.v1.open-loops.resume-follow-up', { schemaVersion: 1, logicalOperationId: followUp.logicalOperationId });
            const refreshed = unwrap(await host.request('command-center.v1.open-loops.get', { schemaVersion: 1, loopId: loop.loopId }));
            if (refreshed?.loop?.loopId === loop.loopId) renderEvidence(disclosure, refreshed);
          } catch (error) { report(error?.message || 'Saved follow-up could not be resumed.'); }
          finally { resume.disabled = false; }
        }, { signal });
        disclosure.append(resume);
      }
    }
    if (nonBlank(loop?.expectedEvent)) disclosure.append(element('p', `Expected next event: ${loop.expectedEvent}`));
    if (nonBlank(loop?.reviewAt)) disclosure.append(element('p', `Review after ${formatInstant(loop.reviewAt)}`));
    const evidence = Array.isArray(detail?.evidence) ? detail.evidence : [];
    if (evidence.length === 0) {
      disclosure.append(element('p', 'No readable source facts are currently available. The source may be unavailable or require a separately authorized reader.'));
      return;
    }
    let hasExactReader = false;
    for (const item of evidence) {
      const article = element('article');
      const interpretedPayment = item.sourceKind === 'processor-interpretation' && item.provenance === 'interpreted-user-assertion';
      article.append(element('h5', item.sourceKind === 'user-clarification' ? 'Your item clarification'
        : interpretedPayment ? 'Interpreted payment assertion'
          : item.sourceKind === 'processor-interpretation' ? 'Interpreted item decision'
            : nonBlank(item.summary) ? item.summary : `${item.type ?? 'Evidence'} from ${item.sourceKind ?? item.sourceSystem ?? 'source'}`));
      const source = [item.sourceSystem, item.sourceKind, item.sourceVersion].filter(nonBlank).join(' · ');
      if (source) article.append(element('p', `Source: ${source}`));
      if (interpretedPayment) article.append(element('p', 'This payment status came from your saved words. Payment has not been independently verified.'));
      const timing = [nonBlank(item.occurredAt) ? `Occurred ${formatInstant(item.occurredAt)}` : null, nonBlank(item.observedAt) ? `Observed ${formatInstant(item.observedAt)}` : null, item.historicalBaseline === true ? 'Historical baseline' : null].filter(Boolean);
      if (timing.length) article.append(element('p', timing.join(' · ')));
      const facts = [
        ['Payee', item.payee], ['Purpose', item.purpose], ['Invoice', item.invoiceId], ['Account', item.accountId],
        ['Booking confirmation', item.appointmentConfirmationId], ['Appointment ends', item.appointmentEndsAt ? formatInstant(item.appointmentEndsAt)
          : item.appointmentConfirmationId ? 'Unverified in this confirmation' : null],
        ['Email sender', item.appointmentProviderVerifiedByOperator ? 'Provider verified by the operator' : null],
        ['Amount', Number.isSafeInteger(item.amount) && nonBlank(item.currency) ? `${item.currency} ${(item.amount / 100).toFixed(2)}` : null],
        ['Due', formatDue(item)], ['Extraction', item.extractionStatus], ['Pages', Array.isArray(item.pageEvidence) && item.pageEvidence.length ? item.pageEvidence.join(', ') : null], ['Event', item.eventKind],
        ['Requirement', nonBlank(item.requirementKind) && nonBlank(item.requirementId) ? `${item.requirementKind}: ${item.requirementId}` : null],
        ['Stage', nonBlank(item.stageId) ? item.stageId : null], ['Choice', item.chosenOption],
        ['Recorded choice', item.recordedChoice], ['Observed choice', item.observedChoice], ['Rationale', item.rationale], ['Assumption', item.assumption],
        ['Assessment', item.assessment], ['Delivered items', Array.isArray(item.fulfilledItemIds) ? item.fulfilledItemIds.join(', ') : null], ['Outstanding items', Array.isArray(item.outstandingItemIds) ? item.outstandingItemIds.join(', ') : null], ['Expected update', item.expectedAt ? formatInstant(item.expectedAt) : null], ['Operator note', item.note], ['Payment status', item.paymentState], ['Status', item.status]
      ].filter(([, value]) => value !== undefined && value !== null && value !== '');
      if (facts.length) {
        const list = element('dl');
        for (const [label, value] of facts) list.append(element('dt', label), element('dd', String(value)));
        article.append(list);
      }
      if (item.extractionStatus === 'pdf-text-extracted') article.append(element('p', 'PDF text extraction is a suggestion. Verify the original before confirming or correcting the obligation.'));
      if (item.sourceAvailable === false) article.append(element('p', 'The original source is currently unavailable. This does not mean the open loop is complete.'));
      const exactNote = item.sourceKind === 'email' && nonBlank(item.sourceReferenceVersion);
      const evidenceRevision = exactNote ? item.sourceReferenceVersion : item.sourceVersion;
      const sourcePage = ((item.sourceKind === 'document' && item.sourceAvailable !== false) || exactNote) && item.topicId === loop?.topicId
        ? exactTopicSourcePage({ ...item, evidenceSourceVersion: evidenceRevision }) : null;
      if (sourcePage) {
        hasExactReader = true;
        const open = element('button', exactNote ? 'Open supporting Note' : 'Open original'); open.type = 'button';
        open.addEventListener('click', async () => {
          if (!readable() || open.disabled) return;
          open.disabled = true;
          try {
            const response = await host.request('command-center.v1.topics.get', { schemaVersion: 1, topicId: item.topicId });
            if (!readable() || unwrap(response)?.topic?.topicId !== item.topicId) throw new Error('The exact source Topic is unavailable.');
            host.navigation.openPage(sourcePage);
          } catch (error) { report(error?.message || 'The original source is unavailable.'); }
          finally { open.disabled = false; }
        }, { signal });
        article.append(open);
        if (exactNote) article.append(element('p', 'The Topic reader checks the retained Note revision and reports if the Note is missing or has changed.'));
      }
      if (item.sourceKind === 'email') {
        let outlookUrl;
        try { outlookUrl = validatedOutlookWebLink(item.originalEmailUrl); } catch { /* absent or unsafe reader destination */ }
        if (item.originalEmailStatus === 'unavailable') article.append(element('p', 'Original Outlook email was unavailable at the last exact lookup. The supporting Note can still be checked independently.'));
        else if (outlookUrl && item.originalEmailStatus === 'available') {
          hasExactReader = true;
          const openEmail = element('a', 'Open original email in Outlook');
          openEmail.href = outlookUrl; openEmail.target = '_blank'; openEmail.rel = 'noopener noreferrer';
          article.append(openEmail, element('p', 'Outlook will verify your access. This link has not been checked for current availability.'));
        } else article.append(element('p', 'Original Outlook email link unavailable. The supporting Note remains available when its exact revision can be verified.'));
      }
      disclosure.append(article);
    }
    if (!hasExactReader) {
      disclosure.append(element('p', 'This evidence has no currently authorized exact reader destination. Use the displayed source system, kind, and version to verify it in its source.'));
    }
  }

  async function submitOpenLoopOperation({ key, method, params, card, pending, success, includeLoopId = true }) {
    const proposed = { schemaVersion: 1, ...(includeLoopId ? { loopId: card.loopId } : {}), expectedRevision: card.revision, ...params };
    const prior = operations.get(key) ?? (method === 'command-center.v1.open-loops.decide'
      ? [...operations.values()].find(operation => operation.method === method && operation.params?.loopId === card.loopId) : undefined);
    if (prior && ['command-center.v1.open-loops.decide', 'command-center.v1.open-loops.clarify', 'command-center.v1.open-loops.payment-status', 'command-center.v1.open-loops.organize'].includes(method)) {
      const { logicalOperationId: _savedId, ...savedIntent } = prior.params;
      if (prior.method !== method || JSON.stringify(savedIntent) !== JSON.stringify(proposed)) {
        throw new Error('An earlier decision has an uncertain outcome. Restore its original choices and retry before making a different decision.');
      }
    }
    const operation = prior ?? { method, params: { logicalOperationId: crypto.randomUUID(), ...proposed } };
    operations.set(key, operation);
    const envelope = await requestSubmittedMutation(operation);
    const response = unwrap(envelope);
    if (envelope?.schemaVersion !== 1 || envelope.status !== 'applied' || envelope.logicalOperationId !== operation.params.logicalOperationId || response?.loop?.loopId !== card.loopId) throw new Error('The action outcome is not confirmed. Retry to reconcile the same operation.');
    if (!current(pending)) return false;
    operations.delete(key);
    if (method === 'command-center.v1.open-loops.clarify') drafts.delete(draftKey(card, 'clarification'));
    if (method === 'command-center.v1.open-loops.decide') drafts.delete(draftKey(card, 'decision'));
    const stopPending = response.reminder?.reason === 'plan-card-reminder-stop' && response.reminder?.status !== 'stopped';
    await load(stopPending ? 'Card saved. Retry the linked reminder stop from the Topic’s plan review.' : success, card.loopId);
    return true;
  }

  function renderQuickCapture(parent, dashboard, pending) {
    const module = element('section'); module.className = 'cc-module cc-quick-capture'; module.dataset.quickCapture = 'true';
    const noteWrite = FIRST_LIVE_FEATURES.noteWrite;
    module.append(element('h3', 'Quick capture'), element('p', noteWrite
      ? 'Capture an explicit task, park an idea, or save a quiet note in one Topic.'
      : 'Capture a task or park an idea in one Topic.'));
    const form = element('form');
    const kindLabel = element('label', 'Type '); const kind = element('select');
    for (const [value, label] of [['task', 'Task'], ['idea', 'Idea'], ['note', 'Note']]) {
      const blocked = value === 'note' && !noteWrite;
      if (blocked && quickCaptureDraft.kind !== 'note') continue;
      const option = element('option', blocked ? 'Previous Note draft (saving unavailable)' : label);
      option.value = value; option.disabled = blocked; kind.append(option);
    }
    kind.value = quickCaptureDraft.kind; kindLabel.append(kind);
    const topicLabel = element('label', ' Topic '); const topic = element('select');
    for (const item of dashboard.topics ?? []) { const option = element('option', item.name ?? item.topicId); option.value = item.topicId; topic.append(option); }
    if (!quickCaptureDraft.topicId && topic.options.length) quickCaptureDraft.topicId = topic.options[0].value;
    topic.value = quickCaptureDraft.topicId; topicLabel.append(topic);
    const titleLabel = element('label', ' What should be remembered? '); const title = element('input'); title.type = 'text'; title.required = true; title.maxLength = 300; title.value = quickCaptureDraft.title; titleLabel.append(title);
    const allowed = () => ['task', 'idea'].includes(kind.value) || (noteWrite && kind.value === 'note');
    const unchangedPending = () => quickCaptureOperation?.draftKey === JSON.stringify(quickCaptureDraft) &&
      quickCaptureOperation.method === (kind.value === 'note' ? 'command-center.v1.notes.create' : 'command-center.v1.open-loops.capture');
    const buttonLabel = () => unchangedPending() ? (quickCaptureDraft.kind === 'note' ? 'Retry note' : 'Retry capture') : quickCaptureDraft.kind === 'note' ? 'Save note' : 'Capture';
    const save = element('button', buttonLabel()); save.type = 'submit'; save.hidden = !allowed();
    const update = () => {
      quickCaptureDraft = { kind: kind.value, topicId: topic.value, title: title.value };
      save.textContent = buttonLabel(); save.hidden = !allowed();
      saveQuickCaptureState();
    };
    kind.addEventListener('change', update, { signal }); topic.addEventListener('change', update, { signal }); title.addEventListener('input', update, { signal });
    form.append(kindLabel, topicLabel, titleLabel, save);
    form.addEventListener('submit', async event => {
      event.preventDefault();
      if (!allowed()) return;
      update();
      if (!current(pending) || !writable() || save.disabled || !quickCaptureDraft.topicId || !quickCaptureDraft.title.trim()) return;
      save.disabled = true;
      try {
        const draftKey = JSON.stringify(quickCaptureDraft);
        if (!unchangedPending()) {
          if (quickCaptureDraft.kind === 'note') {
            const topicResponse = unwrap(await host.request('command-center.v1.topics.get', { schemaVersion: 1, topicId: quickCaptureDraft.topicId }));
            const exactTopic = topicResponse?.topic;
            if (!current(pending) || exactTopic?.topicId !== quickCaptureDraft.topicId || !nonBlank(exactTopic.noteFolderReferenceId)) throw new Error('This Topic does not have an authorized Note Folder. The draft remains available.');
            const logicalOperationId = crypto.randomUUID();
            const day = new Date().toISOString().slice(0, 10);
            quickCaptureOperation = { draftKey, method: 'command-center.v1.notes.create', params: { schemaVersion: 1, logicalOperationId, topicId: quickCaptureDraft.topicId, referenceId: exactTopic.noteFolderReferenceId, path: `Inbox/${day}-${logicalOperationId.slice(0, 8)}.md`, text: `# ${quickCaptureDraft.title.trim()}\n` } };
          } else {
            quickCaptureOperation = { draftKey, method: 'command-center.v1.open-loops.capture', params: { schemaVersion: 1, logicalOperationId: crypto.randomUUID(), captureId: crypto.randomUUID(), capturedAt: new Date().toISOString(), topicId: quickCaptureDraft.topicId, captureKind: quickCaptureDraft.kind, title: quickCaptureDraft.title.trim() } };
          }
          saveQuickCaptureState();
        }
        const response = await host.request(quickCaptureOperation.method, quickCaptureOperation.params);
        const result = unwrap(response);
        if (quickCaptureOperation.method === 'command-center.v1.notes.create') {
          const note = result?.value?.note ?? result?.note;
          if (note?.path !== quickCaptureOperation.params.path || note?.topicId !== undefined && note.topicId !== quickCaptureOperation.params.topicId) throw new Error('The note acknowledgement was incomplete. Retry the unchanged note.');
        } else if (!result?.loop?.loopId || result.loop.topicId !== quickCaptureOperation.params.topicId || !['confirmed', 'suggested'].includes(result.loop.state)) throw new Error('The quick-capture acknowledgement was incomplete. Retry the unchanged capture.');
        const completedKind = quickCaptureDraft.kind;
        quickCaptureOperation = undefined; quickCaptureDraft = { kind: quickCaptureDraft.kind, topicId: quickCaptureDraft.topicId, title: '' }; saveQuickCaptureState();
        await load(completedKind === 'note' ? 'Note saved quietly in the Topic. No obligation was created.' : completedKind === 'idea' ? 'Idea captured for bounded suggestion review.' : 'Task captured and acknowledged.');
      } catch (error) { if (current(pending)) report(error?.message || 'The capture outcome is unknown. Retry the unchanged capture.'); }
      finally { if (current(pending)) save.disabled = false; }
    }, { signal });
    module.append(form); parent.append(module);
    renderSelectedCapture(module, { element, host, unwrap, dashboard, active: () => current(pending) && writable(),
      load: async message => {
        await load(message);
        if (status.isConnected && status.textContent.includes(message)) status.focus();
      }
    });
  }

  function configureSelectedDocumentIntake() {
    const form = element('form'); form.append(element('p', 'Choose one document already authorized for a Topic. Command Center reads its current bytes and revision; this form cannot supply document content.'));
    const topicLabel = element('label', 'Topic '); const topicChoice = element('select'); topicChoice.required = true; topicLabel.append(topicChoice);
    const loadDocuments = element('button', 'Load authorized documents'); loadDocuments.type = 'button';
    const documentLabel = element('label', ' Document '); const documentChoice = element('select'); documentChoice.required = true; documentLabel.append(documentChoice);
    const occurredLabel = element('label', ' Document date '); const occurredAt = element('input'); occurredAt.type = 'datetime-local'; occurredAt.required = true; occurredLabel.append(occurredAt);
    const baselineLabel = element('label', ' Historical baseline through '); const baselineThrough = element('input'); baselineThrough.type = 'datetime-local'; baselineThrough.required = true; baselineLabel.append(baselineThrough);
    const submit = element('button', 'Import selected document'); submit.type = 'submit';
    form.append(topicLabel, loadDocuments, documentLabel, occurredLabel, baselineLabel, submit); intake.append(form);
    let initialized = false; let documents = [];
    const setDocuments = notes => {
      documents = notes.filter(note => note?.sourceKind === 'document' && nonBlank(note.path) && nonBlank(note.sourceReference?.referenceId) && nonBlank(note.sourceReference?.sourceSystem) && note.sourceReference?.sourceKind === 'document');
      documentChoice.replaceChildren();
      for (const [index, note] of documents.entries()) { const option = element('option', note.path); option.value = String(index); documentChoice.append(option); }
      submit.disabled = documents.length === 0;
      if (!documents.length) report('No authorized persisted documents are available for this Topic.');
    };
    intake.addEventListener('toggle', async () => {
      if (!intake.open || initialized || !readable()) return; initialized = true; loadDocuments.disabled = true;
      try {
        const result = unwrap(await readTopicPages(host, () => !signal.aborted && intake.open && readable()));
        const candidates = Object.values(result?.activeGroups ?? {}).flat().filter(topic => nonBlank(topic?.topicId));
        topicChoice.replaceChildren();
        for (const topic of candidates) { const option = element('option', nonBlank(topic.name) ? topic.name : topic.topicId); option.value = topic.topicId; topicChoice.append(option); }
        if (!candidates.length) { report('No active authorized Topic is available for document intake.'); return; }
        loadDocuments.disabled = false;
      } catch (error) { initialized = false; report(error?.message || 'Authorized Topics are unavailable.'); }
    }, { signal });
    loadDocuments.addEventListener('click', async () => {
      if (!readable() || !nonBlank(topicChoice.value) || loadDocuments.disabled) return; loadDocuments.disabled = true;
      try {
        const notes = []; let offset = 0; let cursor; let total; let snapshot;
        for (;;) {
          const result = unwrap(await host.request('command-center.v1.notes.browse', { schemaVersion: 1, topicId: topicChoice.value, offset, limit: 100, includeDocuments: true, ...(cursor ? { cursor } : {}) }));
          if (!Array.isArray(result?.notes) || result.offset !== offset || !Number.isSafeInteger(result.total) || result.total < 0 || typeof result.hasMore !== 'boolean') throw new Error('The authorized document catalog is unavailable.');
          if (total === undefined) { total = result.total; snapshot = result.cursor; }
          else if (result.total !== total || result.cursor !== snapshot) throw new Error('The authorized document catalog changed during retrieval. Retry.');
          notes.push(...result.notes);
          if (!result.hasMore) {
            if (notes.length !== total) throw new Error('The authorized document catalog is incomplete.');
            break;
          }
          if (!Number.isSafeInteger(result.nextOffset) || result.nextOffset <= offset || result.nextOffset >= total || !nonBlank(result.cursor)) throw new Error('The authorized document catalog is incomplete.');
          offset = result.nextOffset; cursor = result.cursor;
        }
        setDocuments(notes);
      } catch (error) { setDocuments([]); report(error?.message || 'Authorized documents are unavailable.'); }
      finally { loadDocuments.disabled = false; }
    }, { signal });
    form.addEventListener('submit', async event => {
      event.preventDefault();
      const note = documents[Number(documentChoice.value)];
      if (!writable() || !note || !occurredAt.value || !baselineThrough.value || submit.disabled) return;
      submit.disabled = true;
      const key = `selected-document:${note.sourceReference.referenceId}:${note.path}`;
      try {
        let operation = operations.get(key);
        if (!operation) {
          operation = { method: 'command-center.v1.open-loops.intake-selected', params: { schemaVersion: 1, logicalOperationId: crypto.randomUUID(), authorization: { sourceSystem: note.sourceReference.sourceSystem, sourceKind: 'document', resourceId: note.sourceReference.referenceId }, baselineThrough: new Date(baselineThrough.value).toISOString(), selections: [{ topicId: topicChoice.value, path: note.path, occurredAt: new Date(occurredAt.value).toISOString(), observedAt: new Date().toISOString() }] } };
          operations.set(key, operation);
        }
        const envelope = await host.request(operation.method, operation.params); const result = unwrap(envelope);
        if (envelope?.schemaVersion !== 1 || envelope.status !== 'applied' || envelope.logicalOperationId !== operation.params.logicalOperationId || result?.schemaVersion !== 1 || !['available', 'unavailable'].includes(result?.freshness?.status)) throw new Error('The selected-document outcome is not confirmed. Retry to reconcile the same operation.');
        operations.delete(key); await load();
        report(result.freshness.status !== 'available'
          ? 'The source is unavailable; the obligation remains open with visible freshness evidence.'
          : result.results.some(item => item?.loop)
            ? 'The selected document was read and reconciled.'
            : 'The selected document was read, but no supported obligation was recognized. No Attention item was created.');
      } catch (error) { report(error?.message || 'The selected-document outcome is unknown. Retry the same operation.'); }
      finally { submit.disabled = documents.length === 0; }
    }, { signal });
  }
  configureSelectedDocumentIntake();

  function appendDecisionControls(row, card, pending, appointment = false) {
    if (!writable() || ['resolved', 'cancelled'].includes(card.state)) return;
    const disclosure = element('details'); disclosure.dataset.openLoopDecisions = 'true';
    disclosure.append(element('summary', appointment ? 'Correct appointment time' : card.state === 'suggested' ? 'Review suggestion' : 'Defer or resolve'));
    const form = element('form'); form.dataset.focusProjection = row.dataset.openLoopProjection ?? 'inventory';
    const decisionLabel = element('label', 'Action '); const decision = element('select');
    const choices = appointment ? [['correct-date', 'Record confirmed appointment start']] : card.state === 'suggested'
      ? [['confirm', 'Confirm this obligation'], ['dismiss', 'Dismiss this suggestion']]
      : [['defer', 'Defer until a review time'], ['correct-date', 'Correct the accepted due date'], ...(card.kind === 'payment' || card.kind === 'response' ? [] : [['resolve', 'Mark resolved']])];
    for (const [value, label] of choices) { const option = element('option', label); option.value = value; decision.append(option); }
    if (!choices.length) return;
    decisionLabel.append(decision);
    const reviewLabel = element('label', ' Review time '); const reviewAt = element('input'); reviewAt.type = 'datetime-local'; reviewLabel.append(reviewAt);
    const correctionLabel = element('label', ' Correct extracted fields '); const applyCorrections = element('input'); applyCorrections.type = 'checkbox'; correctionLabel.prepend(applyCorrections);
    const amountLabel = element('label', ' Corrected amount '); const amount = element('input'); amount.type = 'number'; amount.min = '0.01'; amount.step = '0.01'; if (Number.isSafeInteger(card.amount)) amount.value = (card.amount / 100).toFixed(2); amountLabel.append(amount);
    const currencyLabel = element('label', ' Corrected ISO code '); const currency = element('input'); currency.maxLength = 3; currency.value = nonBlank(card.currency) ? card.currency : 'AUD'; currencyLabel.append(currency);
    const correctDueLabel = element('label', ' Correct due date '); const correctDue = element('input'); correctDue.type = 'checkbox'; correctDueLabel.prepend(correctDue);
    const dateOnlyLabel = element('label', ' Calendar date only '); const dateOnly = element('input'); dateOnly.type = 'checkbox'; dateOnlyLabel.prepend(dateOnly);
    const dueLabel = element('label', appointment ? ' Corrected appointment start (local time) ' : ' Corrected due date and time ');
    const dueAt = element('input'); dueAt.type = 'datetime-local'; dueLabel.append(dueAt);
    const dueDateLabel = element('label', ' Corrected calendar date '); const dueDate = element('input'); dueDate.type = 'date'; dueDateLabel.append(dueDate);
    const rationaleLabel = element('label', ' Rationale '); const rationale = element('textarea'); rationale.required = true; rationale.maxLength = 1000; rationaleLabel.append(rationale);
    const update = () => {
      const deferred = decision.value === 'defer'; const suggestionCorrection = decision.value === 'confirm' && applyCorrections.checked; const correcting = decision.value === 'correct-date' || suggestionCorrection && correctDue.checked;
      reviewLabel.hidden = !deferred; reviewAt.required = deferred;
      correctionLabel.hidden = decision.value !== 'confirm';
      amountLabel.hidden = !suggestionCorrection; currencyLabel.hidden = !suggestionCorrection;
      correctDueLabel.hidden = !suggestionCorrection;
      amount.required = suggestionCorrection; currency.required = suggestionCorrection;
      if (appointment) dateOnly.checked = false;
      dateOnlyLabel.hidden = !correcting || appointment;
      dueLabel.hidden = !correcting || dateOnly.checked; dueAt.required = correcting && !dateOnly.checked;
      dueDateLabel.hidden = !correcting || !dateOnly.checked; dueDate.required = correcting && dateOnly.checked;
    };
    decision.addEventListener('change', update, { signal }); applyCorrections.addEventListener('change', update, { signal }); correctDue.addEventListener('change', update, { signal }); dateOnly.addEventListener('change', update, { signal }); update();
    const save = element('button', 'Save action'); save.type = 'submit';
    form.append(decisionLabel, reviewLabel, correctionLabel, amountLabel, currencyLabel, correctDueLabel, dateOnlyLabel, dueLabel, dueDateLabel, rationaleLabel, save);
    bindDraft(form, card, 'decision', { decision, reviewAt, applyCorrections, amount, currency, correctDue, dateOnly, dueAt, dueDate, rationale }, pending, update);
    form.addEventListener('submit', async event => {
      event.preventDefault();
      if (!current(pending) || !writable() || save.getAttribute('aria-disabled') === 'true' || !rationale.value.trim()) return;
      // Native disabled buttons blur during an asynchronous reply. Keep this
      // control focusable so the existing verified removal handoff can run.
      save.setAttribute('aria-disabled', 'true');
      try {
        const review = decision.value === 'defer' ? new Date(reviewAt.value).toISOString() : undefined;
        const correcting = decision.value === 'correct-date' || decision.value === 'confirm' && applyCorrections.checked && correctDue.checked;
        const due = correcting && !dateOnly.checked ? new Date(dueAt.value).toISOString() : undefined;
        const calendarDue = correcting && dateOnly.checked ? dueDate.value : undefined;
        const dueTimeZone = calendarDue === undefined ? undefined : Intl.DateTimeFormat().resolvedOptions().timeZone;
        const correctedAmount = decision.value === 'confirm' && applyCorrections.checked ? Math.round(Number(amount.value) * 100) : undefined;
        const correctedCurrency = correctedAmount === undefined ? undefined : currency.value.trim().toUpperCase();
        if (correctedAmount !== undefined && (!Number.isSafeInteger(correctedAmount) || correctedAmount <= 0 || !/^[A-Z]{3}$/u.test(correctedCurrency))) throw new Error('Enter a positive corrected amount and three-letter currency.');
        await submitOpenLoopOperation({
          key: `open-loop-decision:${card.loopId}:${decision.value}`,
          method: 'command-center.v1.open-loops.decide',
          params: { decision: decision.value, ...(review === undefined ? {} : { reviewAt: review }), ...(due === undefined ? {} : { dueAt: due }), ...(calendarDue === undefined ? {} : { dueDate: calendarDue, dueTimeZone }), ...(correctedAmount === undefined ? {} : { amount: correctedAmount, currency: correctedCurrency }), rationale: rationale.value.trim() },
          card, pending,
          success: appointment ? 'The confirmed start was updated in Planner.' : decision.value === 'defer' ? 'The item was deferred to the selected review time.' : decision.value === 'correct-date' ? 'The accepted due date was corrected.' : decision.value === 'confirm' ? 'The suggestion was confirmed.' : decision.value === 'dismiss' ? 'The suggestion was dismissed.' : 'The outcome was recorded.'
        });
      } catch (error) { if (current(pending)) report(error?.message || 'Action outcome is unknown. Retry to reconcile the same operation.'); }
      finally { if (current(pending)) save.removeAttribute('aria-disabled'); }
    }, { signal });
    disclosure.append(form); row.append(disclosure);
  }

  function appendClarificationControls(row, card, pending) {
    if (!writable()) return;
    const disclosure = element('details'); disclosure.dataset.openLoopClarification = 'true';
    disclosure.append(element('summary', 'Clarify this item'));
    const form = element('form'); form.dataset.focusProjection = row.dataset.openLoopProjection ?? 'inventory';
    form.append(element('p', 'Save your exact words for this item. Existing accepted details and reminders stay in place until you make a specific correction. This does not mark a payment or task complete or create a rule for other items.'));
    const label = element('label', 'What needs correcting? ');
    const words = element('textarea'); words.required = true; words.maxLength = 1000; label.append(words);
    const save = element('button', 'Save clarification'); save.type = 'submit'; form.append(label, save);
    bindDraft(form, card, 'clarification', { words }, pending);
    form.addEventListener('submit', async event => {
      event.preventDefault();
      if (!current(pending) || !writable() || save.disabled || !words.value.trim()) return;
      save.disabled = true;
      try {
        await submitOpenLoopOperation({ key: `open-loop-clarification:${card.loopId}`,
          method: 'command-center.v1.open-loops.clarify', params: { rationale: words.value.trim() }, card, pending,
          success: 'Your exact words were saved for this item. Its outcome still needs review; no payment or message was sent.' });
      } catch (error) { if (current(pending)) report(error?.message || 'Clarification outcome is unknown. Retry the same words.'); }
      finally { if (current(pending)) save.disabled = false; }
    }, { signal });
    disclosure.append(form); row.append(disclosure);
  }

  let disposeActivity;
  let disposeCoverage;
  let disposeIntakeReview;
  let disposePlannerLanes;
  let disposeAttentionReviews;
  async function openActivityTarget(target, pending, button) {
    if (!current(pending) || !readable() || button.disabled) return;
    button.disabled = true;
    try {
      if (target.kind === 'session') {
        const response = await host.request('command-center.v1.sessions.resolve-native', { schemaVersion: 1, topicId: target.topicId, referenceId: target.referenceId, expectedSessionId: target.sessionId });
        if (!current(pending) || !readable()) return;
        const resolved = unwrap(response);
        const agent = /^agent:([^:]+):.+$/.exec(resolved?.sessionKey ?? '');
        if (!agent || Object.keys(resolved ?? {}).some(key => key !== 'sessionKey')) throw new Error('The exact Activity Conversation is unavailable.');
        host.sessions.open({ sessionKey: resolved.sessionKey, agentId: agent[1] });
      } else {
        const response = await host.request('command-center.v1.topics.get', { schemaVersion: 1, topicId: target.topicId });
        if (!current(pending) || !readable()) return;
        if (unwrap(response)?.topic?.topicId !== target.topicId) throw new Error('The exact Activity Topic is unavailable.');
        host.navigation.openPage({ id: 'topic', params: { topicId: target.topicId } });
      }
    } catch (error) { if (current(pending)) report(error?.message || 'Activity navigation is unavailable.'); }
    finally { if (current(pending)) button.disabled = false; }
  }

  function renderActivity(records, pending, parent) {
    if (!records.length) return;
    const activity = element('section'); activity.className = 'cc-module'; activity.dataset.dashboardSection = 'activity';
    const rows = records.map(record => {
      const target = record.navigation;
      const exact = target?.verified === true && target.topicId === record.topicId && target.referenceId === record.sourceReferenceId;
      const actionLabel = exact && target.kind === 'session' && nonBlank(target.sessionId) ? 'Open Conversation'
        : exact && target.kind === 'source' ? 'Open Topic' : undefined;
      return {
        heading: nonBlank(record.operationKind) ? record.operationKind : nonBlank(record.actionId) ? record.actionId : 'Activity',
        summary: (nonBlank(record.outcome) ? record.outcome : 'recorded') + (nonBlank(record.occurredAt) ? ' · ' + record.occurredAt : ''),
        actionLabel,
        focusIdentity: nonBlank(record.activityId) ? 'activity:' + record.activityId : undefined,
        open: actionLabel && (button => openActivityTarget(target, pending, button))
      };
    });
    parent.append(activity);
    if (mountActivity) {
      disposeActivity = mountActivity(activity, rows);
      return;
    }
    activity.append(element('h2', 'Recent Activity'));
    for (const row of rows) {
      const article = element('article'); article.className = 'cc-activity-card';
      article.append(element('h3', row.heading), element('p', row.summary));
      if (row.open) {
        const button = element('button', row.actionLabel); button.type = 'button';
        if (row.focusIdentity) button.dataset.focusIdentity = row.focusIdentity;
        button.addEventListener('click', () => void row.open(button), { signal });
        article.append(button);
      }
      activity.append(article);
    }
  }

  async function openCoverageOutcome(target, button, pending) {
    if (!current(pending) || button.disabled) return;
    if (target.kind === 'topic-note') {
      host.navigation.openPage({ id: 'topic', params: {
        topicId: target.topicId, sourceReferenceId: target.sourceReferenceId,
        sourcePath: target.sourcePath, evidenceSourceVersion: target.sourceVersion
      } });
      return;
    }
    button.disabled = true;
    try {
      const detail = unwrap(await host.request('command-center.v1.open-loops.get', { schemaVersion: 1, loopId: target.loopId }));
      if (!current(pending) || detail?.loop?.loopId !== target.loopId) return;
      const item = button.closest('li');
      if (!item) return;
      let disclosure = item.querySelector('details[data-intake-outcome-evidence]');
      if (!disclosure) {
        disclosure = element('details'); disclosure.dataset.intakeOutcomeEvidence = 'true';
        disclosure.append(element('summary', 'Source evidence'));
        item.append(disclosure);
      }
      renderEvidence(disclosure, detail); disclosure.open = true;
    } catch (error) { if (current(pending)) report(error?.message || 'The recorded item is unavailable.'); }
    finally { if (current(pending)) button.disabled = false; }
  }

  function renderDashboardPreferences(parent, dashboard, pending) {
    const disclosure = element('details'); disclosure.className = 'cc-module'; disclosure.dataset.dashboardCustomize = 'true'; disclosure.append(element('summary', 'Customize dashboards'));
    const pinLabel = element('label', 'Pinned Topic '); const pin = element('select');
    const automatic = element('option', 'Automatic'); automatic.value = ''; pin.append(automatic);
    for (const topic of dashboard.topics ?? []) { const option = element('option', topic.name ?? topic.topicId); option.value = topic.topicId; pin.append(option); }
    pin.value = dashboardPreferences.pinnedTopicId ?? ''; pinLabel.append(pin); disclosure.append(pinLabel);
    pin.addEventListener('change', () => { dashboardPreferences = { ...dashboardPreferences, pinnedTopicId: pin.value || null }; saveDashboardPreferences(); void load('Dashboard preferences saved.'); }, { signal });
    const labels = { briefings: 'Briefings', topic: 'Pinned Topic', coverage: 'Intake coverage', upcoming: 'Upcoming', waiting: 'Waiting', review: 'Review', someday: 'Someday', activity: 'Recent activity' };
    for (const key of dashboardPreferences.rightOrder) {
      const row = element('div'); row.dataset.preferenceSection = key;
      const visibleLabel = element('label'); const visible = element('input'); visible.type = 'checkbox'; visible.checked = !dashboardPreferences.hidden.includes(key); visibleLabel.append(visible, ` ${labels[key]}`);
      const up = element('button', 'Move up'); up.type = 'button'; up.setAttribute('aria-label', `Move ${labels[key]} up`);
      const down = element('button', 'Move down'); down.type = 'button'; down.setAttribute('aria-label', `Move ${labels[key]} down`);
      visible.addEventListener('change', () => { dashboardPreferences = { ...dashboardPreferences, hidden: visible.checked ? dashboardPreferences.hidden.filter(item => item !== key) : [...new Set([...dashboardPreferences.hidden, key])] }; saveDashboardPreferences(); void load('Dashboard preferences saved.'); }, { signal });
      const move = delta => { const order = [...dashboardPreferences.rightOrder]; const index = order.indexOf(key); const destination = index + delta; if (destination < 0 || destination >= order.length) return; [order[index], order[destination]] = [order[destination], order[index]]; dashboardPreferences = { ...dashboardPreferences, rightOrder: order }; saveDashboardPreferences(); void load('Dashboard preferences saved.'); };
      up.addEventListener('click', () => move(-1), { signal }); down.addEventListener('click', () => move(1), { signal }); row.append(visibleLabel, up, down); disclosure.append(row);
    }
    parent.append(disclosure);
  }

  function renderBriefings(parent, dashboard, pending) {
    const module = element('section'); module.className = 'cc-module cc-briefings'; module.dataset.dashboardSection = 'briefings'; module.append(element('h3', 'Briefings'));
    const rows = Array.isArray(dashboard.briefings) ? dashboard.briefings : [];
    if (!rows.length) module.append(element('p', 'No unread briefings. Read editions remain available in history.'));
    for (const item of rows) {
      const card = element('article'); card.className = 'cc-briefing-card'; card.append(element('h4', item.title), element('p', item.summary));
      const meta = element('p', `${formatInstant(item.publishedAt)} · Priority ${item.priority}`); meta.className = 'cc-kicker'; card.append(meta);
      const actions = element('div'); actions.className = 'cc-widget-actions';
      const open = element('button', 'Open briefing'); open.type = 'button'; open.addEventListener('click', () => { if (current(pending)) host.sessions.open({ sessionKey: item.source.sessionKey }); }, { signal });
      const read = element('button', 'Mark read'); read.type = 'button'; read.disabled = !writable(); read.addEventListener('click', async () => { const key = `briefing-read:${item.editionId}`; const operation = operations.get(key) ?? { method: 'command-center.v1.briefings.set-read', params: { schemaVersion: 1, logicalOperationId: crypto.randomUUID(), editionId: item.editionId, read: true } }; operations.set(key, operation); try { await host.request(operation.method, operation.params); operations.delete(key); if (current(pending)) await load('Briefing marked read. Use history to mark it unread again.'); } catch (error) { if (current(pending)) report(error?.message || 'Briefing was not changed. Retry to reconcile the same operation.'); } }, { signal });
      actions.append(open, read); card.append(actions); module.append(card);
    }
    const readRows = (Array.isArray(dashboard.briefingHistory) ? dashboard.briefingHistory : []).filter(item => item.read);
    const history = element('details'); history.append(element('summary', `Read history (${readRows.length})`));
    for (const item of readRows) {
      const row = element('article'); row.className = 'cc-briefing-history'; row.append(element('h4', item.title), element('p', formatInstant(item.publishedAt)));
      const open = element('button', 'Open'); open.type = 'button'; open.addEventListener('click', () => { if (current(pending)) host.sessions.open({ sessionKey: item.source.sessionKey }); }, { signal });
      const undo = element('button', 'Mark unread'); undo.type = 'button'; undo.disabled = !writable(); undo.addEventListener('click', async () => { const key = `briefing-unread:${item.editionId}`; const operation = operations.get(key) ?? { method: 'command-center.v1.briefings.set-read', params: { schemaVersion: 1, logicalOperationId: crypto.randomUUID(), editionId: item.editionId, read: false } }; operations.set(key, operation); try { await host.request(operation.method, operation.params); operations.delete(key); if (current(pending)) await load('Briefing returned to the unread list.'); } catch (error) { if (current(pending)) report(error?.message || 'Briefing was not changed. Retry to reconcile the same operation.'); } }, { signal });
      const actions = element('div'); actions.className = 'cc-widget-actions'; actions.append(open, undo); row.append(actions); history.append(row);
    }
    module.append(history);
    parent.append(module);
  }

  function renderRoutineOccurrences(parent, dashboard, pending) {
    for (const item of Array.isArray(dashboard.routineOccurrences) ? dashboard.routineOccurrences : []) {
      const card = element('article'); card.className = 'cc-module cc-routine-card'; card.dataset.routineOccurrence = item.occurrenceDate; card.append(element('p', 'Household routine'), element('h3', item.title), element('p', `Due ${formatInstant(item.dueAt)}`)); card.firstChild.className = 'cc-kicker';
      const actions = element('div'); actions.className = 'cc-widget-actions';
      const act = async (action, until) => { const key = `routine:${item.routineId}:${item.occurrenceDate}:${action}`; const operation = operations.get(key) ?? { method: 'command-center.v1.routines.decide', params: { schemaVersion: 1, logicalOperationId: crypto.randomUUID(), routineId: item.routineId, occurrenceDate: item.occurrenceDate, expectedRevision: item.revision, action, ...(until ? { until } : {}) } }; operations.set(key, operation); try { await host.request(operation.method, operation.params); operations.delete(key); if (current(pending)) await load(action === 'complete' ? 'Routine occurrence completed.' : 'Routine occurrence deferred.'); } catch (error) { if (current(pending)) report(error?.message || 'Routine occurrence was not changed. Retry to reconcile the same operation.'); } };
      const complete = element('button', 'Done'); complete.type = 'button'; complete.disabled = !writable(); complete.addEventListener('click', () => void act('complete'), { signal });
      const defer = element('button', 'Later today'); defer.type = 'button'; defer.disabled = !writable(); defer.addEventListener('click', () => void act('defer', new Date(Date.now() + 3 * 3600000).toISOString()), { signal });
      actions.append(complete, defer);
      if (nonBlank(item.topicId)) {
        const topic = element('button', 'Open Topic'); topic.type = 'button';
        topic.addEventListener('click', () => { if (current(pending)) host.navigation.openPage({ id: 'topic', params: { topicId: item.topicId, ...(nonBlank(item.sourceReferenceId) ? { routineSourceReferenceId: item.sourceReferenceId } : {}) } }); }, { signal });
        actions.append(topic);
      }
      card.append(actions); parent.append(card);
    }
  }

  function renderSavingsReviews(parent, dashboard, pending) {
    const topics = new Map((dashboard.topics ?? []).map(topic => [topic.topicId, topic.name]));
    const reviews = (dashboard.savingsReviews ?? []).filter(review => topics.has(review.topicId) &&
      (pageMode === 'planner' ? !topicFilter || review.topicId === topicFilter : review.due));
    if (!reviews.length) return;
    const section = element('section'); section.className = 'cc-module'; section.dataset.savingsReviews = '';
    const list = element('ul');
    for (const review of reviews) {
      const row = element('li');
      const open = element('button', `Review savings for ${topics.get(review.topicId)}`); open.type = 'button';
      open.addEventListener('click', () => {
        if (current(pending)) host.navigation.openPage({ id: 'finances', params: { topicId: review.topicId, section: 'savings' } });
      }, { signal });
      row.append(open, element('p', `${review.due ? 'Review due' : 'Next review'} ${review.dueOn}`));
      list.append(row);
    }
    section.append(element('h2', 'Savings reviews'), list);
    parent.append(section);
  }

  function applyDashboardPreferences(parent) {
    const sections = new Map([...parent.querySelectorAll('[data-dashboard-section]')].map(node => [node.dataset.dashboardSection, node]));
    for (const key of dashboardPreferences.rightOrder) {
      const node = sections.get(key); if (!node) continue; node.hidden = dashboardPreferences.hidden.includes(key); parent.append(node);
    }
  }

  function appendRenovationRelationshipControl(row, card, detail, pending) {
    if (!writable() || ['resolved', 'cancelled'].includes(card.state) || row.querySelector('details[data-renovation-purchase]')) return;
    const requirement = detail?.evidence?.find(item => item.eventKind === 'requirement-recorded' && item.requirementKind === 'purchase' && nonBlank(item.requirementNamespace) && nonBlank(item.requirementId));
    if (!requirement) return;
    const disclosure = element('details'); disclosure.dataset.renovationPurchase = 'true'; disclosure.append(element('summary', 'Confirm exact purchased item'));
    const form = element('form'); form.append(element('p', `This resolves only requirement ${requirement.requirementId}. A name match alone is not accepted.`));
    const purchaseLabel = element('label', 'Purchase or receipt item ID '); const purchaseId = element('input'); purchaseId.required = true; purchaseId.maxLength = 300; purchaseLabel.append(purchaseId);
    const save = element('button', 'Link purchase to requirement'); save.type = 'submit'; form.append(purchaseLabel, save);
    form.addEventListener('submit', async event => {
      event.preventDefault();
      if (!current(pending) || !writable() || save.disabled || !purchaseId.value.trim()) return;
      save.disabled = true;
      const key = `renovation-purchase:${card.loopId}`;
      try {
        let operation = operations.get(key);
        if (!operation) {
          const logicalOperationId = crypto.randomUUID(); const now = new Date().toISOString();
          operation = { method: 'command-center.v1.open-loops.renovation-purchase', params: { schemaVersion: 1, logicalOperationId, expectedRevision: card.revision, reconciliation: { schemaVersion: 1, source: { system: 'command-center', kind: 'explicit-purchase-relationship', externalId: logicalOperationId, version: 'operator-v1' }, requirement: { kind: 'purchase', namespace: requirement.requirementNamespace, id: requirement.requirementId }, purchase: { kind: 'purchase', namespace: requirement.requirementNamespace, id: purchaseId.value.trim() }, occurredAt: now, observedAt: now, historicalBaseline: false, ...(card.topicId ? { topicId: card.topicId } : {}) } } };
          operations.set(key, operation);
        }
        const envelope = await host.request(operation.method, operation.params); const response = unwrap(envelope);
        if (envelope?.schemaVersion !== 1 || envelope.status !== 'applied' || envelope.logicalOperationId !== operation.params.logicalOperationId || response?.loop?.loopId !== card.loopId || response.loop.state !== 'resolved') throw new Error('The purchase relationship outcome is not confirmed. Retry to reconcile the same operation.');
        if (!current(pending)) return;
        operations.delete(key); await load(); if (current(pending)) report('The exact purchase was linked. Other requirements and any return obligation remain separate.');
      } catch (error) { if (current(pending)) report(error?.message || 'The purchase relationship outcome is unknown. Retry to reconcile the same operation.'); }
      finally { if (current(pending)) save.disabled = false; }
    }, { signal });
    disclosure.append(form); row.append(disclosure);
  }

  function appendRenovationRelationshipCorrectionControl(row, card, detail, pending) {
    if (!writable() || card.state !== 'resolved' || row.querySelector('details[data-renovation-purchase-correction]')) return;
    const requirement = detail?.evidence?.find(item => item.eventKind === 'requirement-recorded' && item.requirementKind === 'purchase' && nonBlank(item.requirementNamespace) && nonBlank(item.requirementId));
    const activePurchases = new Map();
    const orderedEvidence = [...(detail?.evidence ?? [])].sort((left, right) => Date.parse(left.occurredAt) - Date.parse(right.occurredAt) || String(left.observationId).localeCompare(String(right.observationId)));
    for (const item of orderedEvidence) {
      if (!['item-purchased', 'purchase-relationship-corrected'].includes(item.eventKind) || !nonBlank(item.purchaseNamespace) || !nonBlank(item.purchaseId)) continue;
      const key = [item.requirementNamespace, item.requirementId, item.purchaseNamespace, item.purchaseId].join('\u0000');
      if (item.eventKind === 'item-purchased') activePurchases.set(key, item);
      else activePurchases.delete(key);
    }
    const purchase = [...activePurchases.values()].at(-1);
    if (!requirement || !purchase || requirement.requirementNamespace !== purchase.purchaseNamespace) return;
    const disclosure = element('details'); disclosure.dataset.renovationPurchaseCorrection = 'true'; disclosure.append(element('summary', 'Correct purchased item relationship'));
    const form = element('form'); form.append(element('p', `This unlinks purchase ${purchase.purchaseId} from requirement ${requirement.requirementId} and reopens only that requirement.`));
    const rationaleLabel = element('label', ' Rationale '); const rationale = element('textarea'); rationale.required = true; rationale.maxLength = 1000; rationaleLabel.append(rationale);
    const save = element('button', 'Unlink purchase and reopen requirement'); save.type = 'submit'; form.append(rationaleLabel, save);
    form.addEventListener('submit', async event => {
      event.preventDefault(); if (!current(pending) || !writable() || save.disabled || !rationale.value.trim()) return; save.disabled = true;
      try {
        const now = new Date().toISOString();
        await submitOpenLoopOperation({ key: `renovation-purchase-correction:${card.loopId}`, method: 'command-center.v1.open-loops.renovation-purchase-correction', params: { correction: { schemaVersion: 1, source: { system: 'command-center', kind: 'explicit-purchase-relationship-correction', externalId: crypto.randomUUID(), version: 'operator-v1' }, requirement: { kind: 'purchase', namespace: requirement.requirementNamespace, id: requirement.requirementId }, purchase: { kind: 'purchase', namespace: purchase.purchaseNamespace, id: purchase.purchaseId }, occurredAt: now, observedAt: now, rationale: rationale.value.trim(), ...(card.topicId ? { topicId: card.topicId } : {}) } }, card, pending, includeLoopId: false, success: 'The incorrect purchase link was removed and the exact requirement was reopened.' });
      } catch (error) { if (current(pending)) report(error?.message || 'The relationship correction is unknown. Retry the same operation.'); }
      finally { if (current(pending)) save.disabled = false; }
    }, { signal });
    disclosure.append(form); row.append(disclosure);
  }

  function appendRenovationFulfilmentControl(row, card, detail, pending) {
    if (!writable() || row.querySelector('details[data-renovation-fulfilment]')) return;
    const requirement = detail?.evidence?.find(item => item.eventKind === 'requirement-recorded' && ['purchase', 'installation'].includes(item.requirementKind) && nonBlank(item.requirementNamespace) && nonBlank(item.requirementId));
    if (!requirement) return;
    const disclosure = element('details'); disclosure.dataset.renovationFulfilment = 'true'; disclosure.append(element('summary', 'Record delivery or installation'));
    const form = element('form'); form.append(element('p', `Record fulfilment only for exact requirement ${requirement.requirementId}. Delivery does not imply installation.`));
    const kindLabel = element('label', 'Outcome '); const kind = element('select');
    for (const [value, label] of [['delivered', 'Delivered'], ['installed', 'Installed']]) { const option = element('option', label); option.value = value; kind.append(option); } kindLabel.append(kind);
    const installationLabel = element('label', ' Installation still required '); const installationRequired = element('input'); installationRequired.type = 'checkbox'; installationRequired.checked = requirement.requirementKind === 'installation'; installationLabel.append(installationRequired);
    const fulfilledLabel = element('label', ' Delivered item IDs '); const fulfilled = element('input'); fulfilled.placeholder = 'tap-body, tap-hose'; fulfilledLabel.append(fulfilled);
    const outstandingLabel = element('label', ' Outstanding item IDs '); const outstanding = element('input'); outstanding.placeholder = 'tap-handle'; outstandingLabel.append(outstanding);
    const expectedLabel = element('label', ' Corrected expected time '); const expectedAt = element('input'); expectedAt.type = 'datetime-local'; expectedLabel.append(expectedAt);
    const noteLabel = element('label', ' Update note '); const note = element('textarea'); note.maxLength = 1000; noteLabel.append(note);
    const update = () => { const delivered = kind.value === 'delivered'; for (const field of [fulfilledLabel, outstandingLabel, expectedLabel, noteLabel]) field.hidden = !delivered; };
    kind.addEventListener('change', update, { signal }); update();
    const save = element('button', 'Record fulfilment'); save.type = 'submit'; form.append(kindLabel, installationLabel, fulfilledLabel, outstandingLabel, expectedLabel, noteLabel, save);
    form.addEventListener('submit', async event => {
      event.preventDefault(); if (!current(pending) || !writable() || save.disabled) return; save.disabled = true;
      try {
        const now = new Date().toISOString();
        const itemIds = value => [...new Set(value.split(',').map(item => item.trim()).filter(Boolean))];
        const fulfilledItemIds = kind.value === 'delivered' ? itemIds(fulfilled.value) : [];
        const outstandingItemIds = kind.value === 'delivered' ? itemIds(outstanding.value) : [];
        if (fulfilledItemIds.some(id => outstandingItemIds.includes(id))) throw new Error('An item cannot be both delivered and outstanding.');
        await submitOpenLoopOperation({ key: `renovation-fulfilment:${card.loopId}`, method: 'command-center.v1.open-loops.renovation-fulfilment', params: { fulfilment: { schemaVersion: 1, source: { system: 'command-center', kind: 'explicit-fulfilment', externalId: crypto.randomUUID(), version: 'operator-v1' }, requirement: { kind: requirement.requirementKind, namespace: requirement.requirementNamespace, id: requirement.requirementId }, fulfilmentKind: kind.value, installationRequired: kind.value === 'installed' ? false : installationRequired.checked, ...(fulfilledItemIds.length ? { fulfilledItemIds } : {}), ...(outstandingItemIds.length ? { outstandingItemIds } : {}), ...(expectedAt.value ? { expectedAt: new Date(expectedAt.value).toISOString() } : {}), ...(note.value.trim() ? { note: note.value.trim() } : {}), occurredAt: now, observedAt: now, historicalBaseline: false, ...(card.topicId ? { topicId: card.topicId } : {}) } }, card, pending, includeLoopId: false, success: kind.value === 'installed' ? 'Installation recorded.' : outstandingItemIds.length ? 'Partial delivery recorded; outstanding items remain open.' : 'Delivery recorded; any required installation remains open.' });
      } catch (error) { if (current(pending)) report(error?.message || 'The fulfilment outcome is unknown. Retry the same operation.'); }
      finally { if (current(pending)) save.disabled = false; }
    }, { signal });
    disclosure.append(form); row.append(disclosure);
  }

  function appendRenovationReplacementControl(row, card, detail, pending) {
    if (!writable() || row.querySelector('details[data-renovation-replacement]')) return;
    const requirement = detail?.evidence?.find(item => item.eventKind === 'requirement-recorded' && item.requirementKind === 'purchase' && nonBlank(item.requirementNamespace));
    if (!requirement) return;
    const disclosure = element('details'); disclosure.dataset.renovationReplacement = 'true'; disclosure.append(element('summary', 'Record replacement follow-up'));
    const form = element('form'); form.append(element('p', 'A replacement purchase and its return, refund, or resale obligation remain separate records.'));
    const field = (labelText, required = true) => { const label = element('label', `${labelText} `); const input = element('input'); input.required = required; input.maxLength = 300; label.append(input); form.append(label); return input; };
    const replacementId = field('Replacement purchase ID'); const replacedItemId = field('Replaced item ID');
    const kindLabel = element('label', 'Follow-up '); const obligationKind = element('select'); for (const value of ['return', 'refund', 'resale']) { const option = element('option', value[0].toUpperCase() + value.slice(1)); option.value = value; obligationKind.append(option); } kindLabel.append(obligationKind); form.append(kindLabel);
    const obligationId = field('Follow-up ID'); const title = field('Follow-up title'); const dueLabel = element('label', 'Deadline '); const due = element('input'); due.type = 'datetime-local'; due.required = true; dueLabel.append(due); form.append(dueLabel);
    const save = element('button', 'Record replacement and follow-up'); save.type = 'submit'; form.append(save);
    form.addEventListener('submit', async event => {
      event.preventDefault(); if (!current(pending) || !writable() || save.disabled || !replacementId.value.trim() || !replacedItemId.value.trim() || !obligationId.value.trim() || !title.value.trim() || !due.value) return; save.disabled = true;
      const key = `renovation-replacement:${card.loopId}`;
      try {
        let operation = operations.get(key);
        if (!operation) {
          const logicalOperationId = crypto.randomUUID(); const now = new Date().toISOString();
          operation = { method: 'command-center.v1.open-loops.renovation-replacement', params: { schemaVersion: 1, logicalOperationId, expectedRevision: 0, replacement: { schemaVersion: 1, source: { system: 'command-center', kind: 'explicit-replacement-follow-up', externalId: logicalOperationId, version: 'operator-v1' }, replacementPurchase: { kind: 'purchase', namespace: requirement.requirementNamespace, id: replacementId.value.trim() }, replacedItem: { kind: 'renovation-item', namespace: requirement.requirementNamespace, id: replacedItemId.value.trim() }, obligation: { kind: obligationKind.value, namespace: requirement.requirementNamespace, id: obligationId.value.trim() }, occurredAt: now, observedAt: now, historicalBaseline: false, title: title.value.trim(), dueAt: new Date(due.value).toISOString(), ...(card.topicId ? { topicId: card.topicId } : {}) } } };
          operations.set(key, operation);
        }
        const envelope = await host.request(operation.method, operation.params); const response = unwrap(envelope);
        if (envelope?.schemaVersion !== 1 || envelope.status !== 'applied' || envelope.logicalOperationId !== operation.params.logicalOperationId || !nonBlank(response?.loop?.loopId) || response.loop.loopId === card.loopId) throw new Error('The separate replacement follow-up was not confirmed. Retry the same operation.');
        if (!current(pending)) return; operations.delete(key); await load(); if (current(pending)) report('Replacement recorded with a separate follow-up obligation.');
      } catch (error) { if (current(pending)) report(error?.message || 'The replacement outcome is unknown. Retry the same operation.'); }
      finally { if (current(pending)) save.disabled = false; }
    }, { signal });
    disclosure.append(form); row.append(disclosure);
  }

  function appendRenovationStageControl(row, card, detail, pending) {
    if (!writable() || row.querySelector('details[data-renovation-stage]')) return;
    const prerequisite = detail?.evidence?.find(item => item.eventKind === 'requirement-recorded' && item.requirementKind === 'prerequisite' && nonBlank(item.stageNamespace) && nonBlank(item.stageId));
    if (!prerequisite) return;
    const disclosure = element('details'); disclosure.dataset.renovationStage = 'true'; disclosure.append(element('summary', 'Set exact renovation stage'));
    const form = element('form'); form.append(element('p', `Only prerequisites for stage ${prerequisite.stageId} will surface together.`));
    const stateLabel = element('label', 'Stage state '); const active = element('select'); for (const [value, label] of [['true', 'Active'], ['false', 'Inactive']]) { const option = element('option', label); option.value = value; active.append(option); } stateLabel.append(active);
    const save = element('button', 'Save stage state'); save.type = 'submit'; form.append(stateLabel, save);
    form.addEventListener('submit', async event => {
      event.preventDefault(); if (!current(pending) || !writable() || save.disabled) return; save.disabled = true; const key = `renovation-stage:${prerequisite.stageNamespace}:${prerequisite.stageId}`;
      try {
        let operation = operations.get(key); if (!operation) { const logicalOperationId = crypto.randomUUID(); const now = new Date().toISOString(); operation = { method: 'command-center.v1.open-loops.renovation-stage', params: { schemaVersion: 1, logicalOperationId, expectedRevision: 0, activation: { schemaVersion: 1, source: { system: 'command-center', kind: 'explicit-stage-state', externalId: logicalOperationId, version: 'operator-v1' }, stage: { kind: 'renovation-stage', namespace: prerequisite.stageNamespace, id: prerequisite.stageId }, active: active.value === 'true', occurredAt: now, observedAt: now, ...(card.topicId ? { topicId: card.topicId } : {}) } } }; operations.set(key, operation); }
        const envelope = await host.request(operation.method, operation.params); const response = unwrap(envelope); if (envelope?.schemaVersion !== 1 || envelope.status !== 'applied' || envelope.logicalOperationId !== operation.params.logicalOperationId || !nonBlank(response?.observationId)) throw new Error('The stage state was not confirmed. Retry the same operation.');
        if (!current(pending)) return; operations.delete(key); await load(); if (current(pending)) report(active.value === 'true' ? 'The exact stage is active.' : 'The exact stage is inactive.');
      } catch (error) { if (current(pending)) report(error?.message || 'The stage outcome is unknown. Retry the same operation.'); }
      finally { if (current(pending)) save.disabled = false; }
    }, { signal }); disclosure.append(form); row.append(disclosure);
  }

  function appendRenovationDecisionConflictControl(row, card, detail, pending) {
    if (!writable() || card.kind !== 'decision' || card.state === 'decision-needed' || row.querySelector('details[data-renovation-conflict]')) return;
    const decision = detail?.evidence?.filter(item => nonBlank(item.decisionId) && nonBlank(item.chosenOption)).at(-1);
    if (!decision) return;
    const disclosure = element('details'); disclosure.dataset.renovationConflict = 'true'; disclosure.append(element('summary', 'Record changed quote or purchase'));
    const form = element('form'); form.append(element('p', `The recorded choice remains ${decision.chosenOption} until you explicitly revise it.`));
    const kindLabel = element('label', 'Evidence kind '); const kind = element('select'); for (const [value, label] of [['revised-quote', 'Revised quote'], ['purchase-vs-choice', 'Purchase differs from choice']]) { const option = element('option', label); option.value = value; kind.append(option); } kindLabel.append(kind);
    const choiceLabel = element('label', 'Observed choice '); const observedChoice = element('input'); observedChoice.required = true; observedChoice.maxLength = 500; choiceLabel.append(observedChoice);
    const scopeLabel = element('label', ' Quote scope comparison '); const scopeComparison = element('select'); for (const [value, label] of [['like-for-like', 'Same scope'], ['different-scope', 'Different scope'], ['unknown', 'Not yet verified']]) { const option = element('option', label); option.value = value; scopeComparison.append(option); } scopeLabel.append(scopeComparison);
    const summaryLabel = element('label', 'Summary '); const summary = element('textarea'); summary.required = true; summary.maxLength = 1000; summaryLabel.append(summary); const save = element('button', 'Record evidence for review'); save.type = 'submit'; form.append(kindLabel, choiceLabel, scopeLabel, summaryLabel, save);
    form.addEventListener('submit', async event => {
      event.preventDefault(); if (!current(pending) || !writable() || save.disabled || !observedChoice.value.trim() || !summary.value.trim()) return; save.disabled = true;
      try { const now = new Date().toISOString(); await submitOpenLoopOperation({ key: `renovation-conflict:${card.loopId}`, method: 'command-center.v1.open-loops.renovation-decision-conflict', params: { conflict: { schemaVersion: 1, decisionId: decision.decisionId, source: { system: 'command-center', kind: kind.value, externalId: crypto.randomUUID(), version: 'operator-v1' }, conflictKind: kind.value, occurredAt: now, observedAt: now, historicalBaseline: false, summary: summary.value.trim(), recordedChoice: decision.chosenOption, observedChoice: observedChoice.value.trim(), scopeComparison: scopeComparison.value, evidenceSelectors: ['explicit-operator-evidence'] } }, card, pending, includeLoopId: false, success: observedChoice.value.trim() === decision.chosenOption ? 'Matching evidence recorded without changing Attention.' : scopeComparison.value === 'like-for-like' ? 'Changed evidence recorded for explicit decision review.' : 'Changed evidence recorded without claiming a like-for-like comparison.' }); }
      catch (error) { if (current(pending)) report(error?.message || 'The changed evidence outcome is unknown. Retry the same operation.'); }
      finally { if (current(pending)) save.disabled = false; }
    }, { signal }); disclosure.append(form); row.append(disclosure);
  }

  function appendReopenControl(row, card, pending) {
    if (!writable() || card.kind !== 'general' || !['resolved', 'cancelled'].includes(card.state)) return;
    const reopen = element('button', 'Reopen task'); reopen.type = 'button';
    reopen.addEventListener('click', async () => {
      if (!current(pending) || !writable() || reopen.disabled) return;
      reopen.disabled = true;
      try {
        await submitOpenLoopOperation({ key: `organize:${card.loopId}:reopen`, method: 'command-center.v1.open-loops.organize',
          params: { action: 'reopen' }, card, pending, success: 'Task reopened.' });
      } catch (error) {
        if (current(pending)) report(error?.message || 'The reopen outcome is unknown. Retry the same action.');
      } finally {
        if (current(pending)) reopen.disabled = false;
      }
    }, { signal });
    row.append(reopen);
  }

  function renderOpenLoops(openLoops, pending, targets = {}) {
    if (!openLoops || typeof openLoops !== 'object' || !Number.isSafeInteger(openLoops.total)) return;
    if (nonBlank(targets.topicId)) {
      const onlyTopic = cards => openLoopsArray(cards).filter(card => card.topicId === targets.topicId);
      const original = openLoops; const source = original.workspace ?? {};
      const highlighted = onlyTopic(original.highlighted); const stageReviews = openLoopsArray(original.stageReviews).map(group => ({ ...group, items: onlyTopic(group.items) })).filter(group => group.items.length);
      const comingUp = onlyTopic(original.comingUp); const waiting = onlyTopic(original.waiting); const suggested = onlyTopic(original.suggested); const deferred = onlyTopic(original.deferred); const reconciliation = onlyTopic(original.reconciliation);
      const groups = Object.fromEntries(Object.entries(source.today?.groups ?? {}).map(([key, cards]) => [key, onlyTopic(cards)]));
      const workspace = { ...source, today: { ...(source.today ?? {}), mandatory: onlyTopic(source.today?.mandatory), planned: onlyTopic(source.today?.planned), groups }, upcoming: onlyTopic(source.upcoming), capacity: onlyTopic(source.capacity), capacityTotal: onlyTopic(source.capacity).length, waiting: onlyTopic(source.waiting), someday: onlyTopic(source.someday), review: { ...(source.review ?? {}), batch: onlyTopic(source.review?.batch), eligibleTotal: onlyTopic(source.review?.batch).length, remaining: 0 }, board: Object.fromEntries(Object.entries(source.board ?? {}).map(([key, cards]) => [key, onlyTopic(cards)])), agenda: openLoopsArray(source.agenda).filter(entry => entry.item?.topicId === targets.topicId) };
      openLoops = { ...original, total: new Set([...highlighted, ...comingUp, ...waiting, ...suggested, ...deferred, ...reconciliation, ...workspace.today.mandatory, ...workspace.today.planned, ...workspace.upcoming, ...workspace.capacity, ...workspace.waiting, ...workspace.someday].map(card => card.loopId)).size, attentionTotal: highlighted.length + stageReviews.length, highlighted, stageReviews, stageReviewTotal: stageReviews.length, comingUp, comingUpTotal: comingUp.length, waiting, waitingTotal: waiting.length, suggested, suggestedTotal: suggested.length, deferred, deferredTotal: deferred.length, reconciliation, reconciliationTotal: reconciliation.length, workspace };
    }
    const primary = targets.primary ?? content;
    const secondary = targets.secondary ?? primary;
    const planner = targets.planner === true;
    const emails = new Map(openLoopsArray(targets.billActions?.rows).filter(row => row?.schemaVersion === 1 &&
      row.availability === 'available' && row.source?.kind === 'outlook' && nonBlank(row.binding?.cardId) &&
      nonBlank(row.topicId) && nonBlank(row.loopId)).map(row => [row.loopId, row]));
    if (targets.item === undefined) for (const card of Object.values(openLoops.workspace?.board ?? {}).flatMap(openLoopsArray)) {
      if (['done', 'linked', 'unavailable'].includes(card.workboardStatus) && !emails.has(card.loopId)) {
        emails.set(card.loopId, { topicId: card.topicId, previewOnly: true, native: { status: card.workboardStatus } });
      }
    }
    const emailFor = card => {
      const email = emails.get(card.loopId);
      return email?.topicId === card.topicId ? email : undefined;
    };
    const focusCards = cards => openLoopsArray(cards).filter(card => !targets.boundBillLoops?.has(card?.loopId) && emailFor(card)?.native?.status !== 'done');
    const openPlannerCard = (row, card) => {
      if (!nonBlank(card.topicId)) return;
      const open = element('button', 'Open in Planner'); open.type = 'button';
      open.addEventListener('click', () => {
        if (current(pending)) host.navigation.openPage({ id: 'planner', params: { topicId: card.topicId, plannerItem: card.loopId } });
      }, { signal });
      row.append(open);
    };
    const afterAttention = [];
    const workspace = openLoops.workspace;
    if (workspace && typeof workspace === 'object') {
      const renderPlanningCard = (parent, card, reason, actionView) => {
        if (!nonBlank(card?.loopId) || !nonBlank(card?.title)) return;
        const email = emailFor(card);
        if (!actionView && !targets.item && email && ((!planner && !email.previewOnly) || email.native?.status === 'done')) return;
        const row = element('article'); row.className = 'cc-work-card'; row.dataset.workspaceLoopId = card.loopId;
        row.dataset.loopKind = card.kind ?? 'general'; row.dataset.cardTitle = card.title.toLocaleLowerCase();
        row.dataset.cardTopic = card.topicId ?? ''; row.dataset.cardState = card.state ?? ''; row.dataset.cardPriority = card.planning?.importance ?? 'normal';
        const words = Array.from(card.title);
        const shortened = pageMode === 'planner' && !targets.item && words.length > 72;
        const heading = shortened ? words.slice(0, 69).join('').replace(/\s+\S*$/u, '').trimEnd() : card.title;
        row.append(element('h3', shortened ? heading + '\u2026' : heading));
        if (shortened) {
          const details = element('details');
          details.append(element('summary', 'Details'), element('p', card.title));
          row.append(details);
        }
        const planning = card.planning ?? {};
        if (email?.previewOnly) {
          if (email.native.status === 'done') row.append(element('p', 'Handled in Workboard'));
          else if (email.native.status === 'unavailable') row.append(element('p', 'Workboard status unavailable. Refresh to check this item.'));
          else openPlannerCard(row, card);
          parent.append(row); return;
        }
        if (planner && (email || card.sharedMessage)) {
          const due = email?.deadline;
          const label = email ? due?.known && due.date ? 'Due on ' + due.date
            : due?.known && due.instant ? 'Due ' + formatInstant(due.instant) : null
            : formatDue(card) && 'Due ' + formatDue(card);
          row.append(element('p', label || 'Deadline unknown'));
          if (planning.plannedAt) row.append(element('p', 'Planned ' + formatInstant(planning.plannedAt)));
          const link = element('a', email ? 'Open exact email in Outlook' : 'Open shared ' + card.sharedMessage.channel);
          try {
            if (email) link.href = validatedOutlookWebLink(email.source.url);
            else { validateSourceLink(card.sharedMessage.sourceUrl); link.href = card.sharedMessage.sourceUrl; }
            link.target = '_blank'; link.rel = 'noopener noreferrer';
            link.addEventListener('click', event => { if (!current(pending)) event.preventDefault(); });
            row.append(link);
          } catch { row.append(element('p', email ? 'Original email link unavailable.' : 'No original link supplied.')); }
        }
        if (email && (email.native?.status !== 'todo' || email.outcome !== 'pending')) {
          row.append(element('p', email.native?.status === 'done' ? 'Handled in Workboard' : 'Review this action in Attention.'));
          parent.append(row); return;
        }
        row.append(element('p', [reason, planning.importance ? `${planning.importance} importance` : null, planning.effortMinutes ? `${planning.effortMinutes} min` : null, planning.contexts?.length ? planning.contexts.join(', ') : null].filter(Boolean).join(' · ')));
        if (card.clarificationPending) row.append(element('p', card.clarificationStatus === 'review-required' ? 'Clarification needs your review' : card.clarificationStatus === 'processing-failed' ? 'Clarification processing failed · review available' : card.clarificationStatus === 'proposal-saved' ? 'Interpretation saved · applying pending' : 'Clarification saved · interpretation pending'));
        if (!planner && card.sharedMessage && !openLoopsArray(openLoops.highlighted).some(item => item.loopId === card.loopId)) openPlannerCard(row, card);
        if (email && !email.canWrite) { parent.append(row); return; }
        if (!writable() || ['resolved', 'cancelled'].includes(card.state)) {
          appendReopenControl(row, card, pending);
          parent.append(row); return;
        }
        if (actionView) {
          const actions = element('details'); actions.className = 'cc-card-actions'; actions.dataset.workspaceSection = actionView;
          actions.append(element('summary', 'Actions')); row.append(actions);
          const ensureForm = () => {
            if (current(pending) && writable() && !actions.querySelector('form')) actions.append(planningForm(card, planning));
          };
          actions.addEventListener('toggle', () => { if (actions.open) ensureForm(); }, { signal });
          // Refresh restores focus before the browser delivers toggle.
          if (transientUiState.disclosures.size && transientUiState.disclosures.has(disclosureKey(actions))) ensureForm();
        } else row.append(planningForm(card, planning));
        parent.append(row);
      };
      function planningForm(card, planning) {
        const form = element('form'); const actionLabel = element('label', 'Action '); const action = element('select');
        const choices = [['plan', 'Plan time'], ['set-priority', 'Set priority']];
        if (!emailFor(card)) {
          choices.push(['start', 'Start'], ['wait', 'Waiting / blocked'], ['review-later', 'Review later'], ['someday', 'Move to Someday'], ['keep', 'Keep available'], ['drop', 'Drop']);
          if (card.kind === 'general') choices.splice(3, 0, ['complete', 'Complete']);
        }
        for (const [value, label] of choices) { const option = element('option', label); option.value = value; action.append(option); }
        actionLabel.append(action);
        const timeLabel = element('label', ' Date and time '); const when = element('input'); when.type = 'datetime-local'; timeLabel.append(when);
        const priorityLabel = element('label', ' Priority '); const priority = element('select'); for (const value of ['critical', 'high', 'normal', 'low']) { const option = element('option', value[0].toUpperCase() + value.slice(1)); option.value = value; priority.append(option); } priority.value = planning.importance ?? 'normal'; priorityLabel.append(priority);
        const update = () => { timeLabel.hidden = !['plan', 'review-later'].includes(action.value); when.required = !timeLabel.hidden; priorityLabel.hidden = action.value !== 'set-priority'; };
        action.addEventListener('change', update, { signal }); update();
        const save = element('button', 'Save'); save.type = 'submit'; form.append(actionLabel, timeLabel, priorityLabel, save);
        form.addEventListener('submit', async event => {
          event.preventDefault(); if (!current(pending) || !writable() || save.disabled) return; save.disabled = true;
          try {
            const params = { action: action.value, ...(action.value === 'plan' ? { plannedAt: new Date(when.value).toISOString() } : {}), ...(action.value === 'review-later' ? { reviewAt: new Date(when.value).toISOString() } : {}), ...(action.value === 'set-priority' ? { importance: priority.value } : {}) };
            await submitOpenLoopOperation({ key: `organize:${card.loopId}:${action.value}`, method: 'command-center.v1.open-loops.organize', params, card, pending, success: 'The item was updated across Today, board and agenda.' });
          } catch (error) { if (current(pending)) report(error?.message || 'The planning outcome is unknown. Retry the same action.'); }
          finally { if (current(pending)) save.disabled = false; }
        }, { signal });
        return form;
      }
      if (targets.item !== undefined) {
        const matches = Object.values(workspace.board ?? {}).flatMap(openLoopsArray).filter(card =>
          card.loopId === targets.item && card.topicId === targets.topicId && (emailFor(card) || card.sharedMessage));
        const back = element('button', 'Back to Planner'); back.type = 'button';
        back.addEventListener('click', () => {
          if (current(pending)) host.navigation.openPage({ id: 'planner', params: { topicId: targets.topicId } });
        }, { signal });
        primary.append(back);
        if (matches.length !== 1) return false;
        renderPlanningCard(primary, matches[0], 'Planned work and the source deadline are tracked separately.');
        const heading = primary.querySelector('h3');
        if (heading) { heading.tabIndex = -1; heading.focus(); }
        return true;
      }
      const todayMandatory = focusCards(workspace.today?.mandatory);
      const todayPlanned = focusCards(workspace.today?.planned);
      if (planner || todayMandatory.length || todayPlanned.length || openLoops.attentionTotal === 0) primary.append(element('h2', 'Today'));
      if (!todayMandatory.length && !todayPlanned.length && openLoops.attentionTotal === 0) { const empty = element('p', 'Nothing needs you today. Choose optional work from When I have capacity.'); empty.className = 'cc-empty'; primary.append(empty); }
      const grouped = workspace.today?.groups ?? {};
      const renderedMandatory = new Set();
      for (const [key, label, reason] of [
        ['overdue', 'Overdue', card => `Overdue since ${formatDue(card) ?? 'an earlier accepted date'}`],
        ['dueToday', 'Due today', card => formatDue(card) ? `Due today · ${formatDue(card)}` : 'Due today'],
        ['decisions', 'Decisions and changes', card => card.whyNow ?? (card.reason ? `Needs consideration: ${card.reason}` : 'Needs a decision without an invented deadline')],
        ['reviews', 'Accepted reviews', card => card.reviewAt ? `Review due ${formatInstant(card.reviewAt)}` : 'Accepted review is due']
      ]) {
        const cards = focusCards(grouped[key]); if (!cards.length) continue;
        primary.append(element('h3', `${label} (${cards.length})`));
        for (const card of cards) { renderedMandatory.add(card.loopId); renderPlanningCard(primary, card, reason(card)); }
      }
      for (const card of todayMandatory) if (!renderedMandatory.has(card.loopId)) renderPlanningCard(primary, card, card.reason ? `Required: ${card.reason}` : 'Required today');
      for (const card of todayPlanned) renderPlanningCard(primary, card, 'Optional planned work');
      const originalCapacity = openLoopsArray(workspace.capacity);
      const capacityCards = focusCards(originalCapacity);
      const capacityTotal = (workspace.capacityTotal ?? originalCapacity.length) - (originalCapacity.length - capacityCards.length);
      const sections = [
        ['Planned / Upcoming', workspace.upcoming, card => formatDue(card) ? `Deadline ${formatDue(card)}`
          : card.planning?.plannedDate ? `Planned ${card.planning.plannedDate} (${card.planning.plannedTimeZone})`
            : card.planning?.plannedAt ? `Planned ${formatInstant(card.planning.plannedAt)}` : `Review ${formatInstant(card.reviewAt)}`],
        [`When I have capacity (${capacityTotal} total)`, capacityCards, () => 'Ready when capacity allows'],
        ['Waiting', workspace.waiting, () => 'Waiting or blocked'],
        [`Review (${workspace.review?.eligibleTotal ?? 0}; ${workspace.review?.remaining ?? 0} after this batch)`, workspace.review?.batch, () => 'Backlog review'],
        ['Someday', workspace.someday, () => 'Parked without urgency']
      ];
      for (const [label, cards, reason] of sections) {
        const disclosure = element('details'); disclosure.dataset.workspaceSection = label; disclosure.append(element('summary', `${label} (${Array.isArray(cards) ? cards.length : 0} shown)`));
        const dashboardSection = label.startsWith('Planned / Upcoming') ? 'upcoming' : label.startsWith('Waiting') ? 'waiting' : label.startsWith('Review') ? 'review' : label.startsWith('Someday') ? 'someday' : null;
        if (dashboardSection) disclosure.dataset.dashboardSection = dashboardSection;
        for (const card of Array.isArray(cards) ? cards : []) renderPlanningCard(disclosure, card, reason(card));
        const capacity = label.startsWith('When I have capacity');
        const destination = planner || capacity ? primary : secondary;
        if (!planner && capacity) afterAttention.push(disclosure); else destination.append(disclosure);
      }
      if (planner) {
        const controls = element('section'); controls.className = 'cc-planner-controls'; controls.setAttribute('aria-label', 'Planner controls');
        const searchLabel = element('label', 'Search'); const search = element('input'); search.type = 'search'; search.placeholder = 'Search work'; search.value = transientUiState.planner.search; searchLabel.append(search);
        const topicLabel = element('label', 'Topic'); const topic = element('select'); topic.dataset.focusIdentity = 'planner-topic'; topic.setAttribute('aria-label', 'Topic'); const allTopics = element('option', 'All Topics'); allTopics.value = ''; topic.append(allTopics);
        // Native handling closes the Workboard action without mutating the
        // captured source. Project its original card once in the Done lane.
        const boardCards = { ...workspace.board };
        const handled = openLoopsArray(boardCards.ready).filter(card => emailFor(card)?.native?.status === 'done');
        if (handled.length) {
          boardCards.ready = boardCards.ready.filter(card => !handled.includes(card));
          boardCards.done = [...openLoopsArray(boardCards.done), ...handled.map(card => ({ ...card, state: 'resolved' }))];
        }
        const completeBoard = Object.values(boardCards).flatMap(openLoopsArray);
        const selectedTopic = targets.topicId ?? transientUiState.planner.topic ?? '';
        const topicIds = [...new Set([...completeBoard.map(card => card.topicId), selectedTopic].filter(nonBlank))].sort();
        // Labels come only from this response's authorized projection, never a name cache.
        const names = new Map((targets.topics ?? []).filter(item => nonBlank(item.topicId) && nonBlank(item.name)).map(item => [item.topicId, item.name]));
        for (const topicId of topicIds) {
          const name = names.get(topicId);
          const duplicate = name && topicIds.some(id => id !== topicId && names.get(id) === name);
          const option = element('option', name ? duplicate ? `${name} (${topicId})` : name : `Topic unavailable (${topicId})`);
          option.value = topicId; topic.append(option);
        }
        topic.value = selectedTopic; topicLabel.append(topic);
        const stateLabel = element('label', 'Status'); const state = element('select'); state.setAttribute('aria-label', 'Status');
        for (const [value, label] of [['', 'All statuses'], ['confirmed', 'Confirmed'], ['monitoring', 'Monitoring'], ['waiting', 'Waiting'], ['decision-needed', 'Decision needed'], ['suggested', 'Suggestions'], ['resolved', 'Resolved']]) { const option = element('option', label); option.value = value; state.append(option); } stateLabel.append(state);
        state.value = transientUiState.planner.state;
        const priorityLabel = element('label', 'Priority'); const importance = element('select'); importance.setAttribute('aria-label', 'Priority');
        for (const [value, label] of [['', 'All priorities'], ['critical', 'Critical'], ['high', 'High'], ['normal', 'Normal'], ['low', 'Low']]) { const option = element('option', label); option.value = value; importance.append(option); } priorityLabel.append(importance);
        importance.value = transientUiState.planner.importance;
        const views = element('div'); views.className = 'cc-view-switcher'; views.setAttribute('aria-label', 'Planner view');
        const boardView = element('button', 'Board'); boardView.type = 'button'; boardView.setAttribute('aria-pressed', 'true');
        const listView = element('button', 'List'); listView.type = 'button'; listView.setAttribute('aria-pressed', 'false');
        const agendaView = element('button', 'Agenda'); agendaView.type = 'button'; agendaView.setAttribute('aria-pressed', 'false');
        views.append(boardView, listView, agendaView); controls.append(searchLabel, topicLabel, stateLabel, priorityLabel, views); primary.append(controls);
        const board = element('details'); board.open = true; board.dataset.topicBoard = 'true'; board.append(element('summary', 'Kanban board'));
        const lanes = element('div'); lanes.className = 'cc-planner-board'; lanes.dataset.focusIdentity = 'planner-lanes'; lanes.setAttribute('role', 'region'); lanes.setAttribute('aria-label', 'Kanban lanes — scroll horizontally for more lanes'); lanes.tabIndex = 0;
        board.append(element('p', 'Scroll horizontally to reach all five lanes. Focus the lanes and use the arrow keys.'));
        const laneViews = [['ready', 'Ready'], ['doing', 'Doing'], ['waiting', 'Waiting'], ['done', 'Done'], ['suggestions', 'Suggestions']]
          .map(([key, label]) => {
            const cards = openLoopsArray(boardCards[key]);
            const rows = document.createDocumentFragment();
            for (const card of cards) renderPlanningCard(rows, card, label, 'board');
            return { key, heading: `${label} (${cards.length})`, empty: cards.length ? '' : `No ${label.toLowerCase()} items.`, rows: Array.from(rows.children) };
          });
        if (mountPlannerLanes) disposePlannerLanes = mountPlannerLanes(lanes, laneViews);
        else for (const view of laneViews) {
          const lane = element('section'); lane.className = 'cc-planner-lane'; lane.dataset.boardLane = view.key;
          lane.append(element('h3', view.heading));
          if (view.empty) lane.append(element('p', view.empty));
          lane.append(...view.rows); lanes.append(lane);
        }
        board.append(lanes);
        primary.append(board);
        const list = element('section'); list.className = 'cc-planner-list'; list.hidden = true; list.setAttribute('aria-label', 'Planner list');
        const uniqueCards = [...new Map(completeBoard.map(card => [card.loopId, card])).values()];
        for (const card of uniqueCards) renderPlanningCard(list, card, 'Planner list', 'list');
        primary.append(list);
        const events = openLoopsArray(workspace.agenda).filter(entry => !entry.item || emailFor(entry.item)?.native?.status !== 'done');
        const agenda = element('details'); agenda.className = 'cc-planner-agenda'; agenda.hidden = true; agenda.open = true; agenda.dataset.agenda = 'true'; agenda.append(element('summary', `Agenda (${events.length})`));
        for (const entry of events) {
          const calendar = entry.kind === 'deadline' && entry.item?.dueDate ? formatDue(entry.item)
            : entry.kind === 'planned' && entry.item?.planning?.plannedDate
              ? `${entry.item.planning.plannedDate} (${entry.item.planning.plannedTimeZone}, calendar date)` : undefined;
          const text = element('p', `${calendar ?? formatInstant(entry.at)} · ${entry.kind} · ${entry.item?.title ?? 'Item'}`);
          agenda.append(text);
          if (entry.kind !== 'appointment' || !nonBlank(entry.item?.loopId)) continue;
          const evidence = element('button', 'Review appointment evidence');
          evidence.type = 'button';
          evidence.setAttribute('aria-label', `Review appointment evidence for ${entry.item.title}`);
          const disclosure = element('details');
          disclosure.hidden = true;
          disclosure.dataset.openLoopProjection = 'Agenda';
          disclosure.append(element('summary', 'Appointment source evidence'));
          evidence.addEventListener('click', async () => {
            if (!current(pending) || evidence.disabled) return;
            evidence.disabled = true;
            try {
              const detail = unwrap(await host.request('command-center.v1.open-loops.get', { schemaVersion: 1, loopId: entry.item.loopId }));
              if (!current(pending) || detail?.loop?.loopId !== entry.item.loopId) return;
              renderEvidence(disclosure, detail);
              appendDecisionControls(disclosure, detail.loop, pending, true);
              disclosure.hidden = false;
              disclosure.open = true;
            } catch (error) {
              if (current(pending)) report(error?.message || 'Appointment evidence is unavailable.');
            } finally { if (current(pending)) evidence.disabled = false; }
          }, { signal });
          agenda.append(evidence, disclosure);
        }
        primary.append(agenda);
        const applyFilters = () => {
          transientUiState.planner = { ...transientUiState.planner, search: search.value, topic: topic.value, state: state.value, importance: importance.value };
          const query = search.value.trim().toLocaleLowerCase();
          for (const card of [...board.querySelectorAll('[data-workspace-loop-id]'), ...list.querySelectorAll('[data-workspace-loop-id]')]) {
            card.hidden = Boolean((query && !card.dataset.cardTitle.includes(query)) || (topic.value && card.dataset.cardTopic !== topic.value) || (state.value && card.dataset.cardState !== state.value) || (importance.value && card.dataset.cardPriority !== importance.value));
          }
        };
        for (const input of [search, topic, state, importance]) input.addEventListener(input === search ? 'input' : 'change', applyFilters, { signal });
        const showView = selectedView => {
          transientUiState.planner.view = selectedView;
          board.hidden = selectedView !== 'board'; list.hidden = selectedView !== 'list'; agenda.hidden = selectedView !== 'agenda';
          for (const [button, value] of [[boardView, 'board'], [listView, 'list'], [agendaView, 'agenda']]) button.setAttribute('aria-pressed', String(value === selectedView));
        };
        boardView.addEventListener('click', () => showView('board'), { signal }); listView.addEventListener('click', () => showView('list'), { signal }); agendaView.addEventListener('click', () => showView('agenda'), { signal });
        showView(transientUiState.planner.view); applyFilters();
      }
    }
    if (planner) {
      primary.append(element('h2', 'Open loops'));
      primary.append(element('p', `${openLoops.attentionTotal} need attention · ${openLoops.comingUpTotal} coming up · ${openLoops.waitingTotal} waiting · ${openLoops.suggestedTotal} suggestions · ${openLoops.deferredTotal} deferred`));
    }
    const stageGroups = Array.isArray(openLoops.stageReviews) ? openLoops.stageReviews.map(group => [`Active renovation stage: ${group.stage?.id ?? 'stage'}`, group.items]) : [];
    const groups = [['Needs attention', openLoops.highlighted], ...stageGroups, ['Coming up', openLoops.comingUp], ['Waiting', openLoops.waiting], ['Suggestions', openLoops.suggested], ['Deferred', openLoops.deferred], ['Needs reconciliation', openLoops.reconciliation]];
    for (const [label, projected] of groups) {
      const destination = planner || ['Needs attention'].includes(label) || label.startsWith('Active renovation') ? primary : secondary;
      const cards = (destination === primary ? focusCards(projected) : openLoopsArray(projected)).filter(card => !emailFor(card));
      if (cards.length === 0) continue;
      const quiet = ['Waiting', 'Suggestions', 'Deferred', 'Needs reconciliation'].includes(label);
      const group = quiet ? element('details') : destination;
      if (quiet) { group.dataset.openLoopGroup = label; group.append(element('summary', `${label} (${cards.length} shown)`)); destination.append(group); }
      else destination.append(element('h3', label));
      for (const card of cards) {
        if (!nonBlank(card.loopId) || !nonBlank(card.title)) continue;
        const row = element('article'); row.className = 'cc-open-loop-card'; row.dataset.openLoopId = card.loopId; row.dataset.openLoopProjection = label; row.dataset.loopKind = card.kind ?? 'general';
        row.append(element('h4', card.title));
        const topicName = targets.topics?.find(topic => topic.topicId === card.topicId)?.name ?? card.topicId;
        const facts = [nonBlank(topicName) ? `Topic: ${topicName}` : null, nonBlank(card.sourceLabel) ? `Source: ${card.sourceLabel}` : null, card.paymentState ?? card.state, Number.isSafeInteger(card.amount) && nonBlank(card.currency) ? `${card.currency} ${(card.amount / 100).toFixed(2)}` : null, formatDue(card) ? `Due ${formatDue(card)}` : null].filter(Boolean);
        if (facts.length) row.append(element('p', facts.join(' · ')));
        if (nonBlank(card.whyNow)) row.append(element('p', card.whyNow));
        if (card.clarificationPending) row.append(element('p', card.clarificationStatus === 'review-required' ? 'Clarification needs your review' : card.clarificationStatus === 'processing-failed' ? 'Clarification processing failed · review available' : card.clarificationStatus === 'proposal-saved' ? 'Interpretation saved · applying pending' : 'Clarification saved · interpretation pending'));
        row.append(element('p', `${Number.isSafeInteger(card.evidenceCount) ? card.evidenceCount : 0} linked source ${card.evidenceCount === 1 ? 'item' : 'items'}.`));
        const evidence = element('button', 'Review evidence'); evidence.type = 'button';
        evidence.addEventListener('click', async () => {
          if (!current(pending) || evidence.disabled) return;
          evidence.disabled = true;
          try {
            const detail = unwrap(await host.request('command-center.v1.open-loops.get', { schemaVersion: 1, loopId: card.loopId }));
            if (!current(pending) || detail?.loop?.loopId !== card.loopId) return;
            let disclosure = row.querySelector('details[data-open-loop-evidence]');
            if (!disclosure) { disclosure = element('details'); disclosure.dataset.openLoopEvidence = 'true'; disclosure.append(element('summary', 'Source evidence')); row.append(disclosure); }
            renderEvidence(disclosure, detail);
            appendRenovationRelationshipControl(row, card, detail, pending);
            appendRenovationRelationshipCorrectionControl(row, card, detail, pending);
            appendRenovationFulfilmentControl(row, card, detail, pending);
            appendRenovationReplacementControl(row, card, detail, pending);
            appendRenovationStageControl(row, card, detail, pending);
            appendRenovationDecisionConflictControl(row, card, detail, pending);
            disclosure.open = true;
          } catch (error) { if (current(pending)) report(error?.message || 'Open-loop evidence is unavailable.'); }
          finally { if (current(pending)) evidence.disabled = false; }
        }, { signal });
        row.append(evidence);
        if (!planner && card.sharedMessage) openPlannerCard(row, card);
        if (pageMode === 'dashboard' && FIRST_LIVE_FEATURES.billActions && writable() && card.kind === 'payment' && card.state === 'confirmed') {
          const reviewBill = element('button', 'Review for Workboard'); reviewBill.type = 'button';
          reviewBill.addEventListener('click', () => {
            if (current(pending) && writable()) host.navigation.openPage({ id: 'attention', params: { billAction: card.loopId } });
          }, { signal });
          row.append(reviewBill);
        }
        if (writable() && card.kind === 'payment' && card.state !== 'suggested' && !['resolved', 'cancelled'].includes(card.state) && !['paid', 'cancelled'].includes(card.paymentState)) {
          const form = element('form');
          const actionDisclosure = element('details'); actionDisclosure.append(element('summary', 'Record payment status'));
          form.append(element('p', 'This records your status assertion. It does not pay the bill or contact the sender.'));
          const statusLabel = element('label', 'Status '); const choice = element('select'); choice.name = 'paymentState';
          for (const [value, label] of [['payment-pending', 'Payment initiated; settlement pending'], ['partially-paid', 'Partially paid'], ['paid', 'Paid and verified by me'], ['disputed', 'Disputed'], ['cancelled', 'Cancelled by the authority'], ['uncertain', 'Needs reconciliation']]) { const option = element('option', label); option.value = value; choice.append(option); }
          statusLabel.append(choice);
          const amountLabel = element('label', ' Amount paid '); const paidAmount = element('input'); paidAmount.name = 'paidAmount'; paidAmount.type = 'number'; paidAmount.min = '0.01'; paidAmount.step = '0.01'; amountLabel.append(paidAmount);
          const currencyLabel = element('label', ' Currency '); const currency = element('input'); currency.name = 'currency'; currency.maxLength = 3; currency.value = card.currency ?? ''; currencyLabel.append(currency);
          const updatePartialInputs = () => { const partial = choice.value === 'partially-paid'; paidAmount.disabled = !partial; currency.disabled = !partial; paidAmount.required = partial; currency.required = partial; };
          choice.addEventListener('change', updatePartialInputs, { signal }); updatePartialInputs();
          const rationaleLabel = element('label', ' Evidence or rationale '); const rationale = element('textarea'); rationale.name = 'rationale'; rationale.required = true; rationale.maxLength = 1000; rationaleLabel.append(rationale);
          const save = element('button', 'Save payment status'); save.type = 'submit';
          form.append(statusLabel, amountLabel, currencyLabel, rationaleLabel, save);
          form.addEventListener('submit', async event => {
            event.preventDefault();
            if (!current(pending) || !writable() || save.disabled || !rationale.value.trim()) return;
            save.disabled = true;
            try {
              const partial = choice.value === 'partially-paid';
              const amountMinor = partial ? Math.round(Number(paidAmount.value) * 100) : undefined;
              if (partial && (!Number.isSafeInteger(amountMinor) || amountMinor <= 0 || !/^[A-Za-z]{3}$/u.test(currency.value.trim()))) throw new Error('Enter a positive partial amount and three-letter currency.');
              await submitOpenLoopOperation({ key: `open-loop-payment:${card.loopId}`, method: 'command-center.v1.open-loops.payment-status', params: { paymentState: choice.value, ...(partial ? { paidAmount: amountMinor, currency: currency.value.trim().toUpperCase() } : {}), rationale: rationale.value.trim() }, card, pending, success: 'Payment status recorded. No payment was submitted.' });
            } catch (error) { if (current(pending)) report(error?.message || 'Payment outcome is unknown. Retry to reconcile the same operation.'); }
            finally { if (current(pending)) save.disabled = false; }
          }, { signal });
          actionDisclosure.append(form); row.append(actionDisclosure);
        } else if (writable() && card.kind === 'response' && !['resolved', 'cancelled'].includes(card.state)) {
          const form = element('form');
          const actionDisclosure = element('details'); actionDisclosure.append(element('summary', 'Record response outcome'));
          form.append(element('p', 'This records that the request was addressed. It does not send a message.'));
          const rationaleLabel = element('label', ' Evidence or rationale '); const rationale = element('textarea'); rationale.required = true; rationale.maxLength = 1000; rationaleLabel.append(rationale);
          const save = element('button', 'Mark response addressed'); save.type = 'submit'; form.append(rationaleLabel, save);
          form.addEventListener('submit', async event => {
            event.preventDefault();
            if (!current(pending) || !writable() || save.disabled || !rationale.value.trim()) return;
            save.disabled = true;
            try {
              await submitOpenLoopOperation({ key: `open-loop-response:${card.loopId}`, method: 'command-center.v1.open-loops.decide', params: { decision: 'resolve', rationale: rationale.value.trim() }, card, pending, success: 'Response outcome recorded. No message was sent.' });
            } catch (error) { if (current(pending)) report(error?.message || 'Response outcome is unknown. Retry to reconcile the same operation.'); }
            finally { if (current(pending)) save.disabled = false; }
          }, { signal });
          actionDisclosure.append(form); row.append(actionDisclosure);
        } else if (writable() && card.kind === 'decision' && card.state === 'decision-needed') {
          const form = element('form');
          const actionDisclosure = element('details'); actionDisclosure.append(element('summary', 'Revise recorded decision'));
          form.append(element('p', 'Record the choice you now want to keep. The prior choice and source evidence remain in history.'));
          const choiceLabel = element('label', 'Chosen option '); const chosenOption = element('input'); chosenOption.required = true; chosenOption.maxLength = 500; choiceLabel.append(chosenOption);
          const rationaleLabel = element('label', ' Rationale '); const rationale = element('textarea'); rationale.required = true; rationale.maxLength = 2000; rationaleLabel.append(rationale);
          const save = element('button', 'Record revised decision'); save.type = 'submit'; form.append(choiceLabel, rationaleLabel, save);
          form.addEventListener('submit', async event => {
            event.preventDefault();
            if (!current(pending) || !writable() || save.disabled || !chosenOption.value.trim() || !rationale.value.trim()) return;
            save.disabled = true;
            try {
              await submitOpenLoopOperation({ key: `renovation-decision:${card.loopId}`, method: 'command-center.v1.open-loops.renovation-decision-revise', params: { chosenOption: chosenOption.value.trim(), rationale: rationale.value.trim(), decidedAt: new Date().toISOString() }, card, pending, success: 'The revised decision was recorded; earlier evidence remains available.' });
            } catch (error) { if (current(pending)) report(error?.message || 'The decision outcome is unknown. Retry to reconcile the same operation.'); }
            finally { if (current(pending)) save.disabled = false; }
          }, { signal });
          actionDisclosure.append(form); row.append(actionDisclosure);
        }
        appendDecisionControls(row, card, pending);
        appendClarificationControls(row, card, pending);
        group.append(row);
      }
    }
    for (const section of afterAttention) primary.append(section);
    const inventory = element('details'); inventory.dataset.openLoopInventory = 'true'; inventory.append(element('summary', `Review all open loops (${openLoops.total})`));
    const inventoryRows = element('section'); inventoryRows.setAttribute('aria-label', 'All open loops');
    const more = element('button', 'Load open loops'); more.type = 'button'; let offset = 0; let cursor;
    const appendInventoryPage = page => {
        for (const loop of page.loops) {
          if (!nonBlank(loop.loopId) || !nonBlank(loop.title) || inventoryRows.querySelector(`[data-open-loop-id="${CSS.escape(loop.loopId)}"]`)) continue;
          const row = element('article'); row.className = 'cc-open-loop-card'; row.dataset.openLoopId = loop.loopId; row.dataset.loopKind = loop.kind ?? 'general';
          row.append(element('h4', loop.title), element('p', [loop.paymentState ?? loop.state, formatDue(loop) ? `Due ${formatDue(loop)}` : null].filter(Boolean).join(' · ')));
          if (nonBlank(loop.attention?.pendingClarificationId)) row.append(element('p', 'Clarification saved · interpretation pending'));
          const evidence = element('button', 'Review evidence'); evidence.type = 'button';
          evidence.addEventListener('click', async () => {
            if (!current(pending) || evidence.disabled) return; evidence.disabled = true;
            try {
              const detail = unwrap(await host.request('command-center.v1.open-loops.get', { schemaVersion: 1, loopId: loop.loopId }));
              if (!current(pending) || detail?.loop?.loopId !== loop.loopId) return;
              let disclosure = row.querySelector('details[data-open-loop-evidence]');
              if (!disclosure) { disclosure = element('details'); disclosure.dataset.openLoopEvidence = 'true'; row.append(disclosure); }
              renderEvidence(disclosure, detail); appendRenovationRelationshipCorrectionControl(row, loop, detail, pending); disclosure.open = true;
            } catch (error) { if (current(pending)) report(error?.message || 'Open-loop evidence is unavailable.'); }
            finally { if (current(pending)) evidence.disabled = false; }
          }, { signal });
          row.append(evidence);
          if (!emailFor(loop)) {
            appendDecisionControls(row, loop, pending);
            appendClarificationControls(row, loop, pending);
            appendReopenControl(row, loop, pending);
          }
          inventoryRows.append(row);
        }
        offset = page.nextOffset ?? offset + page.loops.length;
        cursor = page.nextCursor ?? cursor;
        if (page.hasMore && nonBlank(page.nextCursor)) { more.textContent = 'Load more open loops'; more.disabled = false; }
        else more.remove();
    };
    more.addEventListener('click', async () => {
      if (!current(pending) || more.disabled) return;
      more.disabled = true;
      try {
        const page = unwrap(await host.request('command-center.v1.open-loops.list', { schemaVersion: 1, offset, limit: 20, ...(cursor === undefined ? {} : { cursor }) }));
        if (!current(pending)) return;
        if (!Array.isArray(page?.loops) || page.offset !== offset) throw new Error('The open-loop inventory changed. Refresh before continuing.');
        inventoryPageCount++;
        appendInventoryPage(page);
      } catch (error) { if (current(pending)) { more.disabled = false; report(error?.message || 'The open-loop inventory is unavailable.'); } }
    }, { signal });
    inventory.append(inventoryRows, more); content.append(inventory);
    for (const page of targets.inventoryPages ?? []) appendInventoryPage(page);
  }

  function render(episode) {
    intake.hidden = true;
    content.replaceChildren();
    const card = element('article'); card.dataset.episodeId = episode.episodeId;
    card.append(element('h2', episode.context || 'Attention item'), element('p', `${episode.severity} · ${episode.state}`));
    const evidence = element('details'); evidence.append(element('summary', 'Evidence'));
    const evidenceText = element('pre', text({ diagnosis: episode.diagnosis, evidence: episode.evidenceFacts }));
    evidenceText.style.whiteSpace = 'pre-wrap'; evidence.append(evidenceText); card.append(evidence);
    content.append(card);
    if (episode.sourceCapabilityId === 'topic-review') {
      card.append(element('p', 'Topic Review decisions are not yet available on this native page. No Topic action has been submitted.'));
      return;
    }
    if (!nonBlank(episode.topicId) || !nonBlank(episode.sourceReferenceId) || !nonBlank(episode.sourceRevision)) {
      card.append(element('p', 'The exact Topic source and revision are unavailable. Source Recovery is required before taking an action.'));
      return;
    }
    if (!writable()) card.append(element('p', 'Connect with write access to take an action.'));
    const operation = operations.get(episode.episodeId);
    if (operation) {
      card.append(element('p', `${operation.pending ? 'Action pending' : 'Action outcome not confirmed'} · ${operation.params.logicalOperationId}. Refreshing or reopening this page does not submit another action.`));
      const reconcile = element('button', 'Reconcile same action'); reconcile.type = 'button'; reconcile.disabled = operation.pending || !writable();
      reconcile.addEventListener('click', () => void run(episode, operation), { signal }); card.append(reconcile);
      return;
    }
    if (episode.state !== 'Active') { card.append(element('p', 'This item has no action available in its current state.')); return; }
    for (const action of episode.actions ?? []) {
      if (!nonBlank(action.actionId) || !nonBlank(action.label) || !['mutation', 'navigation'].includes(action.kind)) continue;
      const form = element('form');
      form.append(element('h3', action.label));
      for (const [label, value] of Object.entries(action.target?.disclosure ?? {})) form.append(element('p', `${label}: ${text(value)}`));
      if (action.sideEffects?.length) form.append(element('p', `Side effects: ${action.sideEffects.join(' ')}`));
      let inputValue = () => ({});
      const snooze = ['attention.snooze', 'reminder.snooze'].includes(action.actionId);
      if (snooze) {
        const choices = episode.eligibleSnoozeChoices ?? [];
        if (!choices.length) continue;
        const label = element('label', 'Snooze duration'); const select = element('select');
        for (const choice of choices) { const option = element('option', ({ PT1H: 'One hour', P1D: 'One day', NEXT_0700: 'Tomorrow morning', PT72H: 'Three days', PT168H: 'One week', custom: 'Custom time' })[choice] ?? choice); option.value = choice; select.append(option); }
        label.append(select); form.append(label);
        const timeLabel = element('label', 'Custom snooze time'); const time = element('input'); time.type = 'datetime-local'; timeLabel.append(time); timeLabel.hidden = true; form.append(timeLabel);
        select.addEventListener('change', () => { timeLabel.hidden = select.value !== 'custom'; time.required = !timeLabel.hidden; }, { signal });
        inputValue = () => select.value === 'custom' ? { until: new Date(time.value).toISOString() } : { preset: select.value };
      } else if (Object.keys(action.parameterSchema?.properties ?? {}).some((key) => key !== 'expectedConfigRevision')) {
        const label = element('label', `Parameters for ${action.label} (JSON)`); const input = element('textarea'); input.value = '{}'; input.rows = 4; label.append(input); form.append(label);
        inputValue = () => { const value = JSON.parse(input.value); if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Action parameters must be a JSON object.'); return value; };
      }
      const button = element('button', action.label); button.type = 'submit'; button.disabled = !writable(); form.append(button);
      form.addEventListener('submit', (event) => {
        event.preventDefault();
        if (!writable() || selected !== episode || operations.has(episode.episodeId)) return;
        try {
          const input = inputValue();
          if (['reminder.complete', 'reminder.snooze'].includes(action.actionId)) input.expectedConfigRevision = episode.sourceRevision;
          const approvalId = action.target?.approvalId;
          if (['approval.approve', 'approval.reject'].includes(action.actionId) && !nonBlank(approvalId)) throw new Error('The exact approval is unavailable. Refresh Attention.');
          const params = { schemaVersion: 1, topicId: episode.topicId, sourceReferenceId: episode.sourceReferenceId,
            episodeId: episode.episodeId, expectedEpisodeRevision: episode.revision, expectedSourceRevision: episode.sourceRevision,
            actionId: action.actionId, input, ...(approvalId ? { approvalId } : {}), logicalOperationId: crypto.randomUUID() };
          if (new TextEncoder().encode(JSON.stringify(params)).length > 8192) throw new Error('Action parameters exceed the supported size.');
          const operation = { params, kind: action.kind, pending: false }; operations.set(episode.episodeId, operation);
          void run(episode, operation);
        } catch (error) { report(error.message || 'Check the action parameters.'); }
      }, { signal });
      card.append(form);
    }
  }

  async function run(episode, operation) {
    if (!writable() || operation.pending || selected !== episode) return;
    const pending = ++generation; operation.pending = true; render(episode); report('Submitting the exact action…'); status.focus();
    try {
      const response = await host.request('command-center.v1.attention.act', operation.params);
      const result = unwrap(response);
      if (response?.schemaVersion !== 1 || response.logicalOperationId !== operation.params.logicalOperationId ||
          !['applied', 'approval-required'].includes(result?.status) || result?.episode?.episodeId !== episode.episodeId) throw new Error('The action outcome is not confirmed. Reconcile the same action before choosing another.');
      operations.delete(episode.episodeId);
      if (!current(pending) || !writable()) return;
      if (result.navigation) {
        const target = result.navigation;
        if (operation.kind !== 'navigation' || target.actionId !== operation.params.actionId || target.kind !== 'navigation' || target.target?.topicId !== episode.topicId) throw new Error('The returned destination is not supported on this native page.');
        const response = await host.request('command-center.v1.topics.get', { schemaVersion: 1, topicId: episode.topicId });
        if (!current(pending) || !writable()) return;
        if (unwrap(response)?.topic?.topicId !== episode.topicId) throw new Error('The exact Topic is unavailable.');
        host.navigation.openPage({ id: 'topic', params: { topicId: episode.topicId } }); return;
      }
      await load(result.status === 'approval-required' ? 'Approval is required. Review the exact disclosure below.' : 'Action applied.');
    } catch (error) {
      if (current(pending)) report(error?.message || 'The action outcome is unknown. Reconcile the same action.');
    } finally {
      operation.pending = false;
      if (current(pending) && selected === episode) render(episode);
    }
  }

  async function renderPlannerDetail(pending, supplier) {
    const loopId = supplier ? supplierRequestLoopId : appointmentLoopId;
    const topicId = topicFilter;
    const section = element('section');
    section.className = 'cc-module';
    const heading = element('h2', supplier ? 'Supplier request' : 'Confirmed appointment');
    heading.tabIndex = -1;
    const back = element('button', 'Back to Planner'); back.type = 'button';
    back.addEventListener('click', () => {
      if (current(pending)) host.navigation.openPage({ id: 'planner', ...(nonBlank(topicId) ? { params: { topicId } } : {}) });
    }, { signal });
    section.append(heading, back);
    content.append(section);
    const unavailable = supplier ? 'This supplier request is unavailable in the selected Topic.'
      : 'This confirmed appointment is unavailable in the selected Topic.';
    let detail;
    if (nonBlank(topicId) && nonBlank(loopId) && loopId.length <= 300) {
      try { detail = unwrap(await host.request('command-center.v1.open-loops.get', { schemaVersion: 1, loopId })); }
      catch { /* The exact Planner item could not be verified. */ }
    }
    if (!current(pending)) return;
    const loop = detail?.loop;
    const expected = supplier
      ? loop?.kind === 'response' && detail.evidence?.some(item => item.sourceKind === 'supplier-dispatch')
      : loop?.state === 'confirmed' && loop.expectedEvent === 'Confirmed appointment';
    if (loop?.loopId !== loopId || loop?.topicId !== topicId || !expected) {
      section.append(element('p', unavailable));
      heading.focus();
      report(unavailable);
      return;
    }
    heading.textContent = loop.title;
    const requestStatus = { waiting: 'Waiting for a supplier reply', 'decision-needed': 'Supplier response needs a decision',
      resolved: 'Supplier request resolved' };
    const summary = supplier ? requestStatus[loop.state] ?? 'Supplier request is tracked'
      : `Confirmed appointment · ${formatDue(loop)}`;
    section.insertBefore(element('p', summary), back);
    const evidence = element('details');
    renderEvidence(evidence, { loop, evidence: detail.evidence });
    evidence.open = true;
    section.insertBefore(evidence, back);
    heading.focus();
    report(supplier ? 'Supplier request ready.' : 'Confirmed appointment ready.');
  }

  async function load(message = '', removedLoopId, capture = true) {
    planWorkspace?.dispose(); planWorkspace = undefined;
    if (capture && content.childElementCount) captureTransientUiState();
    disposeActivity?.(); disposeActivity = undefined;
    disposeIntakeReview?.(); disposeIntakeReview = undefined;
    disposeCoverage?.(); disposeCoverage = undefined;
    disposePlannerLanes?.(); disposePlannerLanes = undefined;
    disposeAttentionReviews?.(); disposeAttentionReviews = undefined;
    const pending = ++generation; retireResponseWaiters(); selected = undefined; content.replaceChildren(); setBusy(false); container.inert = !presented || signal.aborted;
    const focusedBill = billTarget();
    const focusedAppointment = pageMode === 'planner' && appointmentLoopId !== undefined;
    const focusedRequest = pageMode === 'planner' && !focusedAppointment && supplierRequestLoopId !== undefined;
    const scopedAttention = pageMode === 'dashboard' && nonBlank(topicAttentionEpisode) && nonBlank(topicFilter) && !recordId && !attentionRecordId && !focusedBill;
    backToTopic.hidden = !scopedAttention;
    intake.hidden = Boolean(recordId || attentionRecordId || scopedAttention || focusedBill) || pageMode === 'planner';
    switchView.textContent = pageMode === 'planner' || focusedBill ? 'Open Dashboard' : 'Open Planner';
    refresh.textContent = focusedRequest ? 'Refresh supplier request' : focusedAppointment ? 'Refresh appointment'
      : focusedBill ? 'Refresh bill action' : pageMode === 'planner' ? 'Refresh Planner' : 'Refresh Dashboard';
    for (const detail of titleGroup.querySelectorAll('.cc-eyebrow, .cc-subtitle')) detail.hidden = focusedBill;
    topics.hidden = focusedBill;
    if (signal.aborted || !presented) return;
    if (!readable()) {
      clearDrafts();
      const disconnected = element('section'); disconnected.className = 'cc-disconnected';
      disconnected.append(element('h2', 'Command Center is not connected'), element('p', 'Email, Chat and Note processing coverage cannot be checked yet. Connect with read access before treating this inbox as complete.'));
      content.append(disconnected); report('Connect with read access to view Attention.'); return;
    }
    setBusy(true); report('Loading Attention…');
    try {
      if (focusedAppointment || focusedRequest) {
        await renderPlannerDetail(pending, focusedRequest);
        return;
      }
      if (focusedBill) {
        const loopId = billActionLoopId;
        const unavailable = 'This bill action is unavailable. Open Dashboard to see current items.';
        if (attentionRecordId || loopId !== undefined && (recordId || !nonBlank(loopId) || loopId.length > 300)) {
          report(unavailable); return;
        }
        const target = loopId === undefined ? { notificationRecord: recordId } : { loopId };
        let row;
        try { row = unwrap(await host.request('command-center.v1.bill-actions.read', { schemaVersion: 1, ...target })); }
        catch { if (current(pending)) report(unavailable); return; }
        if (!current(pending)) return;
        const canReviewAdmission = loopId !== undefined && row?.admissionAvailable === true;
        if (row?.schemaVersion !== 1 || (loopId !== undefined && row.loopId !== loopId)) {
          report(unavailable); return;
        }
        if (row.availability !== 'available' && !canReviewAdmission) { report(nonBlank(row.reason) ? row.reason : unavailable); return; }
        if (row.native?.status === 'done') {
          report('This bill action has already been handled. Open Dashboard to see current items.'); return;
        }
        renderBillActionCards(content, { rows: [row] }, {
          host, signal, operations, current: () => current(pending), writable, reload: load, report, focused: true
        });
        report(message || 'Bill action ready.');
        return;
      }
      if (scopedAttention) {
        const topicTarget = topicFilter;
        const episodeTarget = topicAttentionEpisode;
        const projection = await readTopicAttention(host, topicTarget);
        if (!current(pending)) return;
        const episode = projection.actions.find(row => row.episodeId === episodeTarget);
        if (episode) {
          selected = { ...episode, context: topicAttentionLabel(episode) };
          render(selected);
          report(message || 'Attention item ready.');
        } else {
          report('The exact Attention item is no longer available for this Topic.');
        }
        return;
      }
      const response = await host.request('command-center.v1.dashboard.get', { schemaVersion: 1, activityOffset: 0, activityLimit: 20 });
      if (!current(pending)) return;
      const dashboard = unwrap(response);
      if (!Array.isArray(dashboard?.attention) || !Array.isArray(dashboard?.inProgress)) throw new Error('The Attention destination is unavailable.');
      if (pageMode === 'planner' && plannerItem !== undefined) {
        let billActions = dashboard.billActions;
        const target = Object.values(dashboard.openLoops?.workspace?.board ?? {}).flatMap(openLoopsArray).find(card =>
          card.loopId === plannerItem && card.topicId === topicFilter && ['linked', 'done'].includes(card.workboardStatus));
        if (target && nonBlank(topicFilter) && nonBlank(plannerItem)) {
          try {
            const row = unwrap(await host.request('command-center.v1.bill-actions.read', { schemaVersion: 1, loopId: target.loopId }));
            if (row?.loopId === target.loopId && row.topicId === target.topicId) billActions = { rows: [row] };
          } catch { /* An unavailable exact action cannot fall back to the summary. */ }
          if (!current(pending)) return;
        }
        const found = nonBlank(topicFilter) && nonBlank(plannerItem) && renderOpenLoops(dashboard.openLoops, pending, {
          planner: true, topicId: topicFilter, item: plannerItem, billActions
        });
        report(found ? message || 'Planner card ready.' : 'This Planner item is unavailable in the selected Topic.');
        return;
      }
      const inventoryPages = [];
      let inventoryWarning = '';
      let inventoryOffset = 0; let inventoryCursor;
      // Re-read the same bounded pages through the authorized owner before
      // admitting inventory drafts or restoring their mounted controls.
      try {
        for (let index = 0; index < inventoryPageCount; index++) {
          const page = unwrap(await host.request('command-center.v1.open-loops.list', { schemaVersion: 1, offset: inventoryOffset, limit: 20, ...(inventoryCursor === undefined ? {} : { cursor: inventoryCursor }) }));
          if (!current(pending)) return;
          if (!Array.isArray(page?.loops) || page.offset !== inventoryOffset) throw new Error('The open-loop inventory changed.');
          inventoryPages.push(page);
          if (!page.hasMore || !nonBlank(page.nextCursor)) break;
          inventoryOffset = page.nextOffset ?? inventoryOffset + page.loops.length;
          inventoryCursor = page.nextCursor;
        }
      } catch { if (!current(pending)) return; inventoryPages.length = 0; inventoryWarning = 'The open-loop inventory is unavailable. Unsent inventory drafts were cleared; load the inventory again to continue.'; }
      inventoryPageCount = inventoryPages.length;
      validateDrafts(dashboard, inventoryPages);
      const cards = [...dashboard.attention, ...dashboard.inProgress];
      if (!recordId && !attentionRecordId) {
        const workspace = element('div'); workspace.className = 'cc-workspace'; workspace.dataset.pageMode = pageMode;
        const focus = element('section'); focus.className = 'cc-focus'; focus.setAttribute('aria-label', pageMode === 'planner' ? 'Planner workspace' : 'Focus');
        const dashboards = element('aside'); dashboards.className = 'cc-dashboards'; dashboards.id = 'command-center-dashboards'; dashboards.setAttribute('aria-label', 'Dashboards');
        const organizeTopicCards = topicId => {
          const button = element('button', 'Organize Topic cards'); button.type = 'button';
          button.addEventListener('click', () => {
            if (current(pending)) host.navigation.openPage({ id: 'topic', params: { topicId, returnTo: 'organize-attention' } });
          }, { signal });
          return button;
        };
        if (pageMode === 'dashboard') {
          const focusTitle = element('div'); focusTitle.className = 'cc-zone-head'; focusTitle.append(element('h2', 'Needs you'));
          const jump = element('a', 'Jump to dashboards'); jump.href = '#command-center-dashboards'; jump.className = 'cc-dashboard-jump'; focusTitle.append(jump); focus.append(focusTitle);
          const dashboardsTitle = element('div'); dashboardsTitle.className = 'cc-zone-head'; dashboardsTitle.append(element('h2', 'Topics and context')); dashboards.append(dashboardsTitle);
          renderDashboardPreferences(dashboards, dashboard, pending);
          renderBriefings(dashboards, dashboard, pending);
          const topic = dashboard.topics?.find(item => item.topicId === dashboardPreferences.pinnedTopicId) ?? dashboard.topics?.find(item => /renovat/i.test(item.name)) ?? dashboard.topics?.[0];
          if (topic) {
            const topicCard = element('section'); topicCard.className = 'cc-module cc-topic-widget'; topicCard.dataset.dashboardSection = 'topic'; topicCard.append(element('p', 'Pinned Topic'), element('h3', topic.name)); topicCard.firstChild.className = 'cc-kicker';
            const openLoops = dashboard.openLoops ?? {};
            const projected = openLoops.workspace ?? {};
            const completeBoard = Object.values(projected.board ?? {}).flatMap(openLoopsArray);
            const topicLoops = (completeBoard.length ? completeBoard : [
              ...openLoopsArray(projected.today?.mandatory), ...openLoopsArray(projected.today?.planned), ...openLoopsArray(projected.upcoming), ...openLoopsArray(projected.capacity), ...openLoopsArray(projected.waiting),
              ...openLoopsArray(openLoops.highlighted), ...openLoopsArray(openLoops.comingUp), ...openLoopsArray(openLoops.waiting), ...openLoopsArray(openLoops.suggested), ...openLoopsArray(openLoops.reconciliation)
            ]).filter(item => item.topicId === topic.topicId);
            const topicTotal = new Set(topicLoops.map(item => item.loopId)).size;
            topicCard.append(element('p', `${topicTotal} current item${topicTotal === 1 ? '' : 's'} across the complete workspace board.`));
            const widgetActions = element('div'); widgetActions.className = 'cc-widget-actions';
            const openTopicWork = element('button', `View ${topicTotal} matching item${topicTotal === 1 ? '' : 's'} in Planner`); openTopicWork.type = 'button'; openTopicWork.addEventListener('click', () => { if (current(pending)) host.navigation.openPage({ id: 'planner', params: { topicId: topic.topicId } }); }, { signal }); widgetActions.append(openTopicWork);
            const openTopic = element('button', `Open ${topic.name}`); openTopic.type = 'button'; openTopic.addEventListener('click', () => { if (current(pending)) host.navigation.openPage({ id: 'topic', params: { topicId: topic.topicId } }); }, { signal }); widgetActions.append(openTopic); topicCard.append(widgetActions); dashboards.append(topicCard);
            if (topicTotal && writable()) widgetActions.append(organizeTopicCards(topic.topicId));
          }
          const coverage = element('section'); coverage.className = 'cc-module'; coverage.dataset.dashboardSection = 'coverage';
          const coverageRows = Array.isArray(dashboard.intakeCoverage) ? dashboard.intakeCoverage : [];
          const view = intakeCoverageView(coverageRows, formatInstant);
          const open = (target, button) => openCoverageOutcome(target, button, pending);
          if (mountCoverage) disposeCoverage = mountCoverage(coverage, view, open);
          else renderIntakeCoverage(coverage, view, open);
          dashboards.append(coverage);
          const review = createIntakeReview({ document, host, signal, current: () => current(pending), formatInstant, operations: intakeResumes,
            mountRows: mountIntakeRows, requestMutation: (method, params) => requestSubmittedMutation({ method, params }) });
          disposeIntakeReview = review.dispose;
          coverage.append(review.details);
        } else if (nonBlank(topicFilter)) {
          const filteredTopic = dashboard.topics?.find(item => item.topicId === topicFilter);
          const filter = element('section'); filter.className = 'cc-module'; filter.append(element('h2', `Planner for ${filteredTopic?.name ?? topicFilter}`), element('p', 'Showing this Topic across the complete board, agenda and open-loop views.'));
          const clear = element('button', 'Show all Topics'); clear.type = 'button'; clear.addEventListener('click', () => { if (current(pending)) host.navigation.openPage({ id: 'planner' }); }, { signal }); filter.append(clear); focus.append(filter);
          if (filteredTopic && writable()) filter.append(organizeTopicCards(filteredTopic.topicId));
        }
        workspace.append(focus); if (pageMode === 'dashboard') workspace.append(dashboards); content.append(workspace);
        renderSavingsReviews(focus, dashboard, pending);
        if (pageMode === 'dashboard') renderRoutineOccurrences(focus, dashboard, pending);
        if (pageMode === 'dashboard' && FIRST_LIVE_FEATURES.conversationPlans) planWorkspace = mountConversationPlanWorkspace(dashboards, { host, signal, attentionContainer: focus, current: () => current(pending) });
        const boundBillLoops = pageMode === 'dashboard' ? renderBillActionCards(focus, dashboard.billActions, { host, signal, operations, current: () => current(pending), writable, reload: load, report, bindDraft: (form, row, fields, update) => bindDraft(form, { ...row, revision: row.native.updatedAt }, 'bill-later', fields, pending, update) }) : undefined;
        if (cards.length) {
          const reviews = element('div'); reviews.className = 'cc-attention-reviews';
          const rows = cards.flatMap(card => {
            const recordId = card.attentionRecordId ?? card.notificationRecordId;
            return nonBlank(recordId) ? [{ recordId, label: `Review ${card.context || 'Attention item'}` }] : [];
          });
          const open = recordId => { if (current(pending)) host.navigation.openPage({ id: 'attention', params: { attentionRecord: recordId } }); };
          if (mountAttentionReviews) disposeAttentionReviews = mountAttentionReviews(reviews, rows, open);
          else {
            reviews.append(element('h3', 'Items to review'));
            for (const row of rows) {
              const button = element('button', row.label); button.type = 'button';
              button.dataset.focusIdentity = `attention:${row.recordId}`;
              button.addEventListener('click', () => open(row.recordId), { signal }); reviews.append(button);
            }
          }
          focus.append(reviews);
        }
        renderOpenLoops(dashboard.openLoops, pending, { primary: focus, secondary: pageMode === 'planner' ? focus : dashboards, planner: pageMode === 'planner', topicId: pageMode === 'planner' ? topicFilter : undefined, topics: dashboard.topics, inventoryPages, boundBillLoops, billActions: dashboard.billActions });
        if (pageMode === 'dashboard') renderQuickCapture(focus, dashboard, pending);
        if (pageMode === 'dashboard') { renderActivity(Array.isArray(dashboard?.activity?.records) ? dashboard.activity.records : [], pending, dashboards); applyDashboardPreferences(dashboards); }
        const coverageKnown = Array.isArray(dashboard.intakeCoverage) && dashboard.intakeCoverage.length > 0;
        if (!content.querySelector('[data-open-loop-id],[data-workspace-loop-id],[data-savings-reviews]') && dashboard.billActions === undefined) { const empty = element('h2', 'No actionable items remain'); empty.dataset.attentionEmpty = 'true'; empty.tabIndex = -1; focus.append(empty); }
        restoreTransientUiState(removedLoopId);
        report([message || (cards.length || dashboard.openLoops?.attentionTotal ? 'Review the current Attention items and open loops.' : coverageKnown ? 'No current Attention items. Intake coverage is shown in Dashboards.' : 'No items are shown, but intake coverage is unknown. Do not treat this as a complete inbox.'), inventoryWarning].filter(Boolean).join(' ')); return;
      }
      const matches = cards.filter((card) => recordId
        ? card.notificationRecordIds?.includes(recordId)
        : card.attentionRecordId === attentionRecordId);
      if (matches.length !== 1) { report(`${message ? `${message} ` : ''}The exact Attention item is no longer available in the current inbox. Refresh to check again.`); return; }
      const card = matches[0];
      const detail = unwrap(await host.request('command-center.v1.attention.get', { schemaVersion: 1, episodeId: card.episodeId }))?.episode;
      if (!current(pending)) return;
      if (detail?.episodeId !== card.episodeId || detail.topicId !== card.topicId || detail.sourceReferenceId !== card.sourceReferenceId || !Number.isSafeInteger(detail.revision)) throw new Error('The exact Attention source changed. Refresh before taking an action.');
      selected = { ...detail, context: card.context }; render(selected); report(message || 'Attention item ready.');
    } catch (error) { if (current(pending)) report(error?.message || 'Attention is unavailable.'); }
    finally { if (current(pending)) setBusy(false); }
  }
  refresh.addEventListener('click', () => void load(), { signal });
  topics.addEventListener('click', () => { if (!signal.aborted && presented) { generation++; retireResponseWaiters(); host.navigation.openPage({ id: 'topics' }); } }, { signal });
  switchView.addEventListener('click', () => { if (!signal.aborted && presented) { generation++; retireResponseWaiters(); host.navigation.openPage({ id: pageMode === 'planner' || billTarget() ? 'attention' : 'planner' }); } }, { signal });
  let access = `${readable()}:${host.connection.canWrite}`;
  const unsubscribe = host.subscribe(() => { const next = `${readable()}:${host.connection.canWrite}`; if (next !== access) { access = next; clearDrafts(); void load('', undefined, false); } });
  let disposed = false;
  const cleanup = () => {
    if (disposed) return;
    disposed = true;
    planWorkspace?.dispose();
    generation++;
    retireResponseWaiters();
    clearDrafts();
    unsubscribe();
    disposeActivity?.();
    disposeIntakeReview?.();
    disposeCoverage?.();
    disposePlannerLanes?.();
    disposeAttentionReviews?.();
    disposeTitle?.();
    container.inert = false;
    mountRoot.replaceChildren();
  };
  signal.addEventListener('abort', cleanup, { once: true });
  void load();
  if (signal.aborted) cleanup();
  return {
    update(next) {
      if (recordId === next.props.notificationRecord && attentionRecordId === next.props.attentionRecord &&
          topicAttentionEpisode === next.props.topicAttentionEpisode && billActionLoopId === next.props.billAction && topicFilter === next.props.topicId &&
          appointmentLoopId === next.props.appointment && supplierRequestLoopId === next.props.supplierRequest && plannerItem === next.props.plannerItem && presented === next.presented) return;
      recordId = next.props.notificationRecord; attentionRecordId = next.props.attentionRecord;
      topicAttentionEpisode = next.props.topicAttentionEpisode;
      billActionLoopId = next.props.billAction; topicFilter = next.props.topicId; presented = next.presented;
      appointmentLoopId = next.props.appointment; supplierRequestLoopId = next.props.supplierRequest; plannerItem = next.props.plannerItem;
      void load();
    },
    focus() { refresh.focus(); },
    dispose() { lifetime.abort(); cleanup(); }
  };
}

const openLoopsArray = value => Array.isArray(value) ? value : [];

export function mountPlannerPage(container, context, operations = new Map(), renderers) {
  return mountAttentionPage(container, context, operations, 'planner', renderers);
}
import { FIRST_LIVE_FEATURES } from './release-scope.mjs';
import { mountConversationPlanWorkspace } from './conversation-plan-workspace.mjs';
