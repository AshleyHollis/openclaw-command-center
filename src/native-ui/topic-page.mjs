import { createNativeTopicNavigation } from './topic-navigation.mjs';
import { exactTopicSourcePage } from './topic-source-navigation.mjs';
import { mountTopicOverview, readTopicAttention } from './topic-overview.mjs';
import { readNativeNote, readNativeDocument } from './note-read.mjs';
import { encodeNoteText, beginNativeNoteOperation, settleNativeNoteOperation, createNativeState, subscribeNativeState } from './mutations.mjs';
import { createNativeCreationForm, createNativeNoteCreationForm } from './creation-form.mjs';
import { FIRST_LIVE_FEATURES } from './release-scope.mjs';
import { mountConversationPlanWorkspace } from './conversation-plan-workspace.mjs';
import { mountAttentionPlanReview } from './attention-plan-review.mjs';
import { mountAttentionOrganization } from './attention-organization.mjs';
import { readerStyles } from './reader-layout.mjs';
import { loadTopicCatalog, topicCatalogPageSize } from './topic-catalog.mjs';
import { createTopicFileTree } from './topic-file-tree.mjs';
import { topicSourceAvailable } from './topic-source-availability.mjs';
import { mountTopicAnalysis } from './topic-analysis.mjs';
import { renderGroupedSearchResults } from './search-results.mjs';
import { createNoteSuggestionActions } from './note-proposals.mjs';
import { renderFilesSyncStatus } from './files-sync-status.mjs';
import { renderPoolLog } from './pool-log.mjs';
import { readPoolLog, writePoolLogEntry } from './pool-log-format.mjs';

export const nativeExplorerCompleteCatalogLimit = 500;

export function nativeExplorerCatalogEntries(allNotes, pageNotes, limit = nativeExplorerCompleteCatalogLimit) {
  if (!Array.isArray(allNotes) || !Array.isArray(pageNotes) || !Number.isSafeInteger(limit) || limit < 1) throw new TypeError('Native explorer catalog selection is invalid');
  return allNotes.length <= limit ? allNotes : pageNotes;
}

/** Topic policy stays in the backend; OpenClaw owns routing and Chat. */
function mountReaderChrome(reader, { breadcrumb, noteTitle, noteModes, documentAction, content, source,
  suggestionMenu, suggestionDialog, backToOverview }) {
  const documentHeader = reader.ownerDocument.createElement('div'); documentHeader.className = 'reader-document-header';
  const readerBody = reader.ownerDocument.createElement('div'); readerBody.className = 'reader-body';
  documentHeader.append(noteTitle, noteModes, documentAction);
  if (suggestionMenu) documentHeader.append(suggestionMenu);
  if (backToOverview) documentHeader.append(backToOverview);
  readerBody.append(content, source);
  reader.append(breadcrumb, documentHeader, readerBody);
  if (suggestionDialog) reader.append(suggestionDialog);
  return { readerBody, dispose: () => reader.replaceChildren() };
}

export function mountTopicPage(container, context, state = createNativeState(), { panel = false, docked = false, useNativeExplorer = true, verifyContext, proposalPanel, lastConversations = new Map(), renderOverview, renderReader } = {}) {
  const host = context.host;
  let activeContext = context;
  const lifetime = new AbortController();
  const signal = AbortSignal.any([context.signal, host.signal, lifetime.signal]);
  let topicId = context.props.topicId;
  let presented = context.presented;
  let generation = 0;
  let catalogGeneration = 0;
  let reading = new AbortController();
  let writing = new AbortController();
  let topic;
  let planWorkspace;
  const planHost = container.ownerDocument.createElement('div');
  let selected;
  let catalogAllNotes = [];
  let catalogNotes = [];
  let catalogOffset = 0;
  let filterOffset = 0;
  let catalogTotal = 0;
  let catalogNextOffset = null;
  let pendingCatalogOffset = null;
  let catalogConversations = [];
  let catalogHistories = [];
  let noteText = '';
  let noteView = 'reading';
  let renderGeneration = 0;
  const documentUrls = new Set();
  let preview;
  let handledSourceRequest;
  let verifiedCitation;
  let restoreAttentionFocus = context.props.returnTo === 'needs-you';
  const drafts = state.drafts;
  const views = state.readerViews ??= new Map();
  let viewState;
  let compact = false;
  let creation;
  let noteCreation;
  let nativeExplorer;
  // The native layout is authoritative after its first activation. A later
  // file selection must never undo an explicit user pane swap.
  let panelPromotionRequested = false;
  const canUseNativeExplorer = panel && useNativeExplorer && typeof host.components?.mountFileExplorer === 'function';
  const navigation = createNativeTopicNavigation({ signal, get connection() { return host.connection; },
    request: (method, params) => host.request(method, params), sessions: host.sessions });
  const document = container.ownerDocument;
  const element = (tag, text) => { const node = document.createElement(tag); if (text) node.textContent = text; if (tag === 'button') node.className = 'btn btn--sm'; return node; };
  const sourceRequest = props => {
    if (props?.sourceReferenceId === undefined && props?.sourcePath === undefined && props?.evidenceSourceVersion === undefined) return null;
    const target = exactTopicSourcePage({ ...props, topicId });
    if (!target) return Object.freeze({ invalid: true });
    return Object.freeze({ referenceId: target.params.sourceReferenceId, path: target.params.sourcePath, evidenceSourceVersion: target.params.evidenceSourceVersion });
  };
  const sourceRequestKey = props => JSON.stringify([props?.topicId ?? null, props?.sourceReferenceId ?? null, props?.sourcePath ?? null,
    props?.evidenceSourceVersion ?? null, props?.routineSourceReferenceId ?? null, props?.poolLogSourceReferenceId ?? null, props?.poolLogEntryId ?? null,
    props?.attentionNoteReferenceId ?? null, props?.attentionNoteRevision ?? null, props?.attentionNoteHeading ?? null]);
  const heading = element('h1', 'Topic'); heading.tabIndex = -1;
  const status = element('p'); status.setAttribute('role', 'status');
  const announcement = element('p'); announcement.className = 'reader-announcement'; announcement.setAttribute('role', 'status');
  const announce = (text) => { status.textContent = ''; announcement.textContent = text; };
  const back = element('button', 'All Topics'); back.type = 'button';
  const chat = element('button', 'Continue Chat'); chat.type = 'button'; chat.disabled = true; chat.classList.add('topic-continue');
  const finances = element('button', 'Open Finances'); finances.type = 'button'; finances.disabled = true;
  const cooking = element('button', 'Open Cooking and Pantry'); cooking.type = 'button'; cooking.disabled = true;
  const research = element('button', 'Open Research and Purchases'); research.type = 'button'; research.disabled = true;
  const supplier = element('button', 'Open Supplier Requests'); supplier.type = 'button'; supplier.disabled = true;
  const refresh = element('button', 'Refresh Notes'); refresh.type = 'button';
  const creationActions = element('section'); creationActions.setAttribute('aria-label', 'Topic Conversation actions');
  const archive = element('details');
  const archiveSummary = element('summary', 'Archived conversations');
  const archivedList = element('ul');
  archive.append(archiveSummary, archivedList);
  const conversationsLabel = element('h2', 'Conversations'); conversationsLabel.id = `native-topic-conversations-${crypto.randomUUID()}`;
  const conversationStatus = element('p'); conversationStatus.setAttribute('role', 'status');
  const conversations = element('ul'); conversations.id = `native-topic-conversations-${crypto.randomUUID()}`; conversations.dataset.topicConversations = ''; conversations.setAttribute('aria-labelledby', conversationsLabel.id);
  const historiesLabel = element('h2', 'Imported History'); historiesLabel.id = `native-topic-histories-${crypto.randomUUID()}`;
  const historyStatus = element('p'); historyStatus.setAttribute('role', 'status');
  const histories = element('ul'); histories.id = `native-topic-histories-list-${crypto.randomUUID()}`; histories.setAttribute('aria-labelledby', historiesLabel.id);
  const filterLabel = element('label', 'Filter filenames'); filterLabel.htmlFor = `native-note-filter-${crypto.randomUUID()}`;
  const filter = element('input'); filter.type = 'search'; filter.id = filterLabel.htmlFor; filter.placeholder = 'Filter titles or filenames'; filter.autocomplete = 'off';
  const filterStatus = element('p'); filterStatus.setAttribute('role', 'status'); filterStatus.id = `native-note-filter-status-${crypto.randomUUID()}`;
  filter.setAttribute('aria-describedby', filterStatus.id);
  const tree = element('section'); tree.id = `native-topic-notes-tree-${crypto.randomUUID()}`; tree.dataset.topicNotes = ''; tree.setAttribute('aria-label', 'Topic files');
  tree.style.maxInlineSize = '100%';
  const fileTree = createTopicFileTree(tree, { sourceKindFor, filterControl: filter, signal, onSelect: note => {
    if (!presented || !readable() || signal.aborted) return;
    if (sourceKindFor(note) === 'document') void openDocument(note, { userInitiated: true });
    else void openNote(note, { userInitiated: true });
  } });
  const notePageStatus = element('p'); notePageStatus.setAttribute('role', 'status');
  const previousNotes = element('button', 'Previous Notes'); previousNotes.type = 'button'; previousNotes.disabled = true;
  const nextNotes = element('button', 'Next Notes'); nextNotes.type = 'button'; nextNotes.disabled = true;
  const notePagination = element('nav'); notePagination.setAttribute('aria-label', 'Note pages'); notePagination.append(previousNotes, nextNotes);
  const findNotes = element('details');
  const findForm = element('form');
  const findLabel = element('label', 'Find text in saved Notes');
  const findInput = element('input'); findInput.type = 'search'; findInput.required = true; findInput.maxLength = 120;
  findLabel.append(findInput);
  const findSubmit = element('button', 'Find in Notes'); findSubmit.type = 'submit'; findSubmit.disabled = true;
  const findStatus = element('p'); findStatus.setAttribute('role', 'status');
  const findResults = element('ul');
  findForm.append(findLabel, findSubmit);
  findNotes.append(element('summary', 'Find text in Topic Notes'),
    element('p', 'Checks the first 20 Notes in the current filename filter. Counts matching lines and checklist marks in saved text.'),
    findForm, findStatus, findResults);
  const searchPane = element('section'); searchPane.setAttribute('aria-label', 'Search this Topic');
  searchPane.className = 'reader-topic-search';
  const searchForm = element('form');
  const searchLabel = element('label', 'Search this Topic');
  const searchInput = element('input'); searchInput.type = 'search'; searchInput.maxLength = 256; searchInput.required = true;
  searchInput.placeholder = 'Notes and conversations';
  searchInput.autocomplete = 'off';
  searchLabel.append(searchInput);
  const searchSubmit = element('button', 'Search'); searchSubmit.type = 'submit';
  const searchStatus = element('p'); searchStatus.setAttribute('role', 'status');
  const searchResults = element('div'); searchResults.dataset.topicSearchResults = '';
  searchForm.append(searchLabel, searchSubmit); searchPane.append(searchForm, searchStatus, searchResults);
  const emptyReaderTitle = panel ? 'Select a Note' : 'Choose a file to preview';
  const noteTitle = element('h2', emptyReaderTitle);
  const breadcrumb = element('nav'); breadcrumb.className = 'reader-breadcrumb'; breadcrumb.setAttribute('aria-label', 'File path');
  const noteModes = element('div'); noteModes.setAttribute('role', 'group'); noteModes.setAttribute('aria-label', 'Note view');
  const readingMode = element('button', 'Reading'); readingMode.type = 'button';
  const sourceMode = element('button', 'Source'); sourceMode.type = 'button';
  const content = element('article'); content.setAttribute('role', 'region'); content.setAttribute('aria-label', 'Note content'); content.tabIndex = 0;
  content.style.overflowWrap = 'anywhere'; content.style.lineHeight = '1.65'; content.style.maxInlineSize = '80ch'; content.style.paddingBlock = '0.5rem';
  const source = element('pre'); source.setAttribute('role', 'region'); source.setAttribute('aria-label', 'Note source'); source.tabIndex = 0;
  source.style.whiteSpace = 'pre-wrap'; source.style.overflowWrap = 'anywhere'; source.style.lineHeight = '1.65'; source.style.maxInlineSize = '80ch'; source.hidden = true;
  const documentAction = element('button', 'Download'); documentAction.setAttribute('aria-label', 'Download original attachment'); documentAction.type = 'button'; documentAction.hidden = true;
  const copyCitation = element('button', 'Copy citation'); copyCitation.type = 'button'; copyCitation.hidden = true;
  noteModes.append(readingMode, sourceMode, copyCitation);
  const notesWorkspace = element('section'); notesWorkspace.dataset.topicNotesWorkspace = ''; notesWorkspace.setAttribute('aria-label', 'Topic Notes workspace');
  notesWorkspace.style.minInlineSize = '0';
  const files = element('section'); files.className = 'reader-files'; files.setAttribute('aria-label', 'Files');
  const filesSyncStatus = element('p'); filesSyncStatus.className = 'reader-sync-status';
  renderFilesSyncStatus(filesSyncStatus);
  const nativeExplorerHost = element('section'); nativeExplorerHost.dataset.nativeTopicFiles = '';
  nativeExplorerHost.hidden = !canUseNativeExplorer;
  if (!panel) {
    const filesHeader = element('div'); filesHeader.className = 'reader-files-header';
    filesHeader.append(element('h2', 'Files'), refresh);
    files.append(filesHeader);
    filterLabel.className = 'reader-visually-hidden';
  }
  files.append(filesSyncStatus, nativeExplorerHost, filterLabel, filter, filterStatus, tree, notePageStatus, notePagination);
  if (canUseNativeExplorer) {
    // The selected replacement is still an ordinary native Files panel. The
    // host rail supplies its own search and keyboard semantics, so avoid
    // rendering a second, visually competing browser beside it.
    filterLabel.hidden = true;
    filter.hidden = true;
    filterStatus.hidden = true;
    tree.hidden = true;
    notePageStatus.hidden = true;
    notePagination.hidden = true;
    refresh.hidden = true;
  }
  const reader = element('section'); reader.className = 'reader-document'; reader.setAttribute('aria-label', 'Reader');
  const suggestion = FIRST_LIVE_FEATURES.noteProposals ? createNoteSuggestionActions(document, signal) : undefined;

  notesWorkspace.append(files, reader);
  const toggleFiles = element('button', 'Hide Files'); toggleFiles.type = 'button'; toggleFiles.setAttribute('aria-expanded', 'true'); toggleFiles.setAttribute('aria-controls', tree.id);
  const focusReader = element('button', 'Go to reader'); focusReader.type = 'button';
  const focusFiles = element('button', 'Go to Files'); focusFiles.type = 'button'; noteModes.append(focusFiles);
  focusReader.classList.add('reader-skip'); focusFiles.classList.add('reader-skip');
  const overview = panel ? null : mountTopicOverview({ element, signal, chat, heading, render: renderOverview,
    onReview(episode) {
      if (!presented || !readable()) return;
      cancel();
      host.navigation.openPage({ id: 'attention', params: { topicId, topicAttentionEpisode: episode.episodeId } });
    },
    onNote: note => openNote(note, { userInitiated: true }),
    onConversation: conversation => void openOverviewConversation(conversation)
  });
  const readerControls = { breadcrumb, noteTitle, noteModes, documentAction, content, source,
    suggestionMenu: suggestion?.menu, suggestionDialog: suggestion?.dialog, backToOverview: overview?.back };
  const { readerBody, dispose: disposeReader } = (renderReader ?? mountReaderChrome)(reader, readerControls);
  const toolbar = element('div'); toolbar.className = 'reader-toolbar';
  const sections = [];
  const analysis = !panel && FIRST_LIVE_FEATURES.analysis ? mountTopicAnalysis({
    element, host, signal, current: target => !signal.aborted && presented && readable() && topic === target
  }) : null;
  let conversationDetails;
  if (panel) {
    toolbar.append(heading, refresh, toggleFiles, focusReader);
  } else {
    const header = element('header'); header.className = 'reader-topic-header';
    toolbar.append(heading, refresh, toggleFiles, focusReader, finances, cooking, research, supplier);
    header.append(back, toolbar, overview.root);
    const details = element('details'); details.className = 'reader-topic-details';
    conversationDetails = details;
    details.open = context.props.returnTo === 'organize-attention';
    const conversationSection = element('section');
    conversationSection.append(conversationsLabel, conversationStatus, conversations, creationActions, archive);
    conversationSection.append(planHost);
    const historySection = element('section');
    historySection.append(historiesLabel, historyStatus, histories);
    const detailBody = element('div'); detailBody.className = 'reader-topic-detail-body';
    detailBody.append(conversationSection, historySection);
    details.append(element('summary', 'Conversations and history'), detailBody);
    sections.push(header);
    if (FIRST_LIVE_FEATURES.search) sections.push(searchPane);
    sections.push(details);
    if (analysis) sections.push(analysis.pane);
    if (FIRST_LIVE_FEATURES.noteRead) sections.push(findNotes);
  }
  status.className = 'reader-status';
  const paneHelp = element('details'); paneHelp.append(element('summary', 'Workspace help'), element('p', 'Use the native pane controls alongside Chat to return Chat to the centre or change its docking. Hide or Show Files keeps this browser available. Session files are separate from Topic Notes; uploads are not automatically filed or incorporated into Notes.'));
  paneHelp.className = 'reader-pane-help'; paneHelp.hidden = !panel || docked;
  const editorLabel = element('label', 'Note draft');
  const editor = element('textarea'); editor.rows = 18; editor.style.inlineSize = '100%'; editor.style.boxSizing = 'border-box'; editorLabel.append(editor);
  const noteState = element('p'); noteState.dataset.noteState = ''; noteState.setAttribute('role', 'status'); noteState.id = `native-note-state-${crypto.randomUUID()}`; noteState.tabIndex = -1;
  editor.setAttribute('aria-describedby', noteState.id);
  const save = element('button', 'Save Note'); save.type = 'button';
  const reconcile = element('button', 'Check save outcome'); reconcile.type = 'button'; reconcile.hidden = true;
  const reload = element('button', 'Reload authoritative Note'); reload.type = 'button';
  const discard = element('button', 'Discard draft and use authoritative Note'); discard.type = 'button'; discard.hidden = true;
  const editing = element('section'); editing.hidden = true;
  const editorHelp = element('p', 'Drafts and uncertain save inputs are retained only during this plugin activation. Reloading or reconnecting loses these local drafts. Ctrl+S or Cmd+S saves this Note.');
  editing.append(...(FIRST_LIVE_FEATURES.noteWrite ? [editorLabel, noteState, save, reconcile, reload, discard, editorHelp] : [noteState, reconcile, reload]));
  const footer = element('p', 'Read-only · Edit Notes in your external Note application.'); footer.className = 'reader-footer';
  // A native host may mount a page into a ShadowRoot. Keep the view marker on
  // its host in that case without assuming the supplied mount is an element.
  const shadowRoot = container instanceof ShadowRoot;
  const pageMarker = shadowRoot ? container.host : container;
  if (pageMarker?.dataset) pageMarker.dataset.topicReaderPage = panel ? 'panel' : 'page';
  container.replaceChildren(readerStyles(document, shadowRoot), ...(panel ? [toolbar] : sections), status, announcement, paneHelp, notesWorkspace,
    ...(FIRST_LIVE_FEATURES.noteWrite || FIRST_LIVE_FEATURES.poolLogWrite ? [editing] : []), footer);
  const readable = () => host.connection.connected && host.connection.canRead;
  const topicWritable = () => topic?.lifecycle === 'active' && topic.paraCategory !== 'archive';
  function showPanelInMain() {
    if (!panel || docked) return true;
    if (typeof activeContext.panel?.showInMain !== 'function') {
      status.textContent = 'This OpenClaw host cannot show Topic Notes in the centre pane.';
      return false;
    }
    if (!panelPromotionRequested) {
      activeContext.panel.showInMain();
      panelPromotionRequested = true;
    }
    return true;
  }
  const current = (pending) => !signal.aborted && presented && readable() && pending === generation;
  const currentCatalog = (pending) => !signal.aborted && presented && readable() && pending === catalogGeneration;
  const report = (error) => { if (!signal.aborted && presented && error?.name !== 'AbortError') { status.textContent = host.redact(error?.message || 'Topic is unavailable.'); renderNativeExplorer(); } };
  let searchGeneration = 0;
  function cancel() { planWorkspace?.dispose(); planWorkspace = undefined; suggestion?.reset(); generation += 1; catalogGeneration += 1; searchGeneration += 1; reading.abort(); preview?.dispose(); preview = undefined; writing.abort(); writing = new AbortController(); navigation.cancel(); }
  function clearDocumentUrls() { for (const url of documentUrls) URL.revokeObjectURL(url); documentUrls.clear(); }
  const draftKey = (descriptor) => JSON.stringify([descriptor.topicId, descriptor.referenceId]);
  const sameDocumentSelection = (candidate, descriptor) => candidate?.sourceKind === 'document' && candidate.topicId === descriptor.topicId && candidate.referenceId === descriptor.referenceId && candidate.path === descriptor.path && candidate.observedRevision === descriptor.observedRevision;
  const fileName = (path) => path.split('/').filter(Boolean).at(-1) || path;
  function showReaderPath(path = '', displayTitle) {
    const parts = path.split('/').filter(Boolean);
    noteTitle.textContent = parts.length ? displayTitle || parts.at(-1) : emptyReaderTitle;
    if (!panel) noteModes.hidden = !parts.length;
    noteTitle.title = path; breadcrumb.hidden = parts.length < 2;
    const items = document.createDocumentFragment();
    for (const part of parts.slice(0, -1)) items.append(element('li', part));
    const list = element('ol'); list.append(items); breadcrumb.replaceChildren(list);
  }
  function rememberSelection(userInitiated) {
    if (viewState) viewState.selected = selected && { ...selected };
    for (const button of tree.querySelectorAll('button[data-path]')) {
      if (button.dataset.path === selected?.path && button.dataset.referenceId === selected?.referenceId) button.setAttribute('aria-current', 'true');
      else button.removeAttribute('aria-current');
    }
    readerBody.scrollTop = 0;
    renderNativeExplorer();
    if (compact && userInitiated) { setFilesVisible(false); toggleFiles.focus({ preventScroll: true }); }
  }
  const citationIsCurrent = () => Boolean(verifiedCitation && selected === verifiedCitation && !signal.aborted && presented && readable() && noteView === 'reading');
  const refreshCitation = () => { copyCitation.hidden = !citationIsCurrent(); };
  async function renderNoteView() {
    refreshCitation();
    const pending = ++renderGeneration;
    const reading = noteView === 'reading';
    readingMode.setAttribute('aria-pressed', String(reading)); sourceMode.setAttribute('aria-pressed', String(!reading));
    content.hidden = !reading; source.hidden = reading;
    // Release the inactive representation, including a large textarea's value.
    // The authoritative read remains in noteText for the next mode switch.
    const clear = (container) => {
      for (const viewer of container.querySelectorAll('[data-large-note-viewer]')) viewer.value = '';
      container.replaceChildren();
      delete container.dataset.largeNote;
    };
    if (!noteText) { clear(content); clear(source); return; }
    if (!reading) {
      clear(content);
      clear(source);
      const { renderReadOnlySource } = await import('./note-render.mjs');
      if (signal.aborted || !presented || noteView !== 'source' || pending !== renderGeneration) return;
      renderReadOnlySource(source, noteText);
      return;
    }
    clear(source);
    content.textContent = 'Rendering Note…';
    try {
      const { renderReadOnlyMarkdown } = await import('./note-render.mjs');
      if (signal.aborted || !presented || noteView !== 'reading' || pending !== renderGeneration) return;
      const history = document.createElement('div');
      const descriptor = selected;
      const poolLog = renderPoolLog(history, noteText, {
        fromRoutine: activeContext.props?.routineSourceReferenceId === descriptor?.referenceId,
        focusEntryId: activeContext.props?.poolLogSourceReferenceId === descriptor?.referenceId ? activeContext.props?.poolLogEntryId : undefined,
        saveEntry: FIRST_LIVE_FEATURES.poolLogWrite && !panel && descriptor && topicWritable()
          && topicSourceAvailable(topic, 'note_folder') && host.connection.canWrite
          ? entry => savePoolEntry(descriptor, entry)
          : undefined,
        createFollowUp: !panel && descriptor && topicWritable() && host.connection.canWrite
          && typeof host.navigation.pageHref === 'function' ? entry => createPoolFollowUp(descriptor, entry) : undefined
      });
      if (!poolLog) { renderReadOnlyMarkdown(content, noteText); return; }
      if (poolLog.markdown.trim()) renderReadOnlyMarkdown(content, poolLog.markdown);
      else content.replaceChildren();
      content.append(history);
    } catch (error) { if (!signal.aborted && presented && noteView === 'reading' && pending === renderGeneration) report(error); }
  }
  function sourceKindFor(item) {
    return item.sourceKind ?? item.sourceReference?.sourceKind ?? (item.path.toLocaleLowerCase().endsWith('.md') ? 'note' : 'document');
  }
  function catalogMatches() {
    const query = filter.value.trim().toLocaleLowerCase();
    return query ? catalogAllNotes.filter(note => note.path.toLocaleLowerCase().includes(query) || note.displayTitle?.toLocaleLowerCase().includes(query)) : null;
  }
  function changeCatalogQuery(query) {
    clearFind();
    filter.value = query;
    if (viewState) viewState.filter = query;
    filterOffset = 0;
    renderNoteTree(catalogMatches(), { resetPosition: true });
  }
  function renderNoteTree(matches = catalogMatches(), { resetPosition = false } = {}) {
    // The host uses its own Files presentation. Only the fallback needs the
    // full hierarchy and per-folder pages; filtered results keep one pager.
    const remaining = catalogAllNotes.length < catalogTotal;
    if (!canUseNativeExplorer) fileTree.render(
      matches ? matches.slice(filterOffset, filterOffset + topicCatalogPageSize) : catalogAllNotes,
      { viewState, searching: matches !== null, selection: selected, complete: !remaining, resetPosition }
    );
    filterStatus.textContent = matches
      ? `${matches.length} matching Topic file${matches.length === 1 ? '' : 's'}.${remaining ? ' Checking more files…' : ''}`
      : `${catalogTotal} Topic files available.`;
    renderCatalogPagination(matches);
    renderNativeExplorer(matches);
  }
  function renderNativeExplorer(matches = catalogMatches()) {
    if (!canUseNativeExplorer || !viewState) return;
    const page = matches ? matches.slice(filterOffset, filterOffset + topicCatalogPageSize) : catalogNotes;
    const entries = nativeExplorerCatalogEntries(matches ?? catalogAllNotes, page)
      .map(note => ({ path: note.path, name: note.displayTitle || fileName(note.path), kind: 'file' }));
    const persistedExpandedPaths = [...(viewState.folders ?? new Map()).entries()].filter(([, open]) => open).map(([path]) => path);
    // A quick filename/path filter must reveal its nested matches. Keep this
    // derived expansion separate from the user's persistent tree preference,
    // so clearing the filter restores the exact prior browsing layout.
    const expandedPaths = filter.value.trim()
      ? [...new Set(entries.flatMap(({ path }) => path.split('/').filter(Boolean).slice(0, -1).map((_, index, parts) => parts.slice(0, index + 1).join('/'))))]
      : persistedExpandedPaths;
    const props = {
      rootLabel: topic?.name ?? 'Topic files',
      currentPath: viewState.browserPath ?? '',
      query: filter.value,
      // Passing an expanded-path model selects the host's persistent tree
      // presentation. It deliberately receives only the already-authorized
      // catalog, never a filesystem root or a fetch capability.
      entries,
      selectedPath: selected?.path ?? null,
      expandedPaths,
      loading: !topic || !catalogNotes.length && status.textContent === 'Loading Topic Notes…',
      // Do not leave a prior catalog actionable while its identity is unknown.
      // An empty native catalog is the only presentation allowed during a
      // disconnect, rebinding, or failed catalog read.
      error: !catalogNotes.length && /^(Connect with read access|Select a Topic|The (?:exact )?Note catalogue)/u.test(status.textContent) ? status.textContent : null,
      onBrowsePath: (path) => {
        if (!viewState || !catalogAllNotes.some((note) => note.path === path || note.path.startsWith(`${path}/`))) return;
        viewState.browserPath = path;
        renderNoteTree();
      },
      onExpandedPathsChange: (paths) => {
        if (!viewState) return;
        // Filter expansion is derived solely to reveal matching descendants.
        // Do not let disclosure changes while that derived view is active
        // replace the user's pre-filter layout preference.
        if (filter.value.trim()) return;
        const next = [...new Set(paths)].sort();
        const previous = [...(viewState.folders ?? new Map()).entries()]
          .filter(([, open]) => open)
          .map(([path]) => path)
          .sort();
        // The host component computes its next disclosure set from its current
        // props. Update it after a real change so a second nested disclosure
        // extends the persisted branch rather than replacing its ancestor.
        if (next.length === previous.length && next.every((path, index) => path === previous[index])) return;
        for (const path of [...viewState.folders.keys()]) viewState.folders.delete(path);
        for (const path of next) viewState.folders.set(path, true);
        // `update` preserves the host renderer's own scroll position; it is
        // not a remount. Keeping props current is necessary for the next
        // nested disclosure to retain earlier ancestors.
        renderNativeExplorer();
      },
      onSelect: (path) => {
        const note = catalogAllNotes.find((candidate) => candidate.path === path);
        if (note) void (sourceKindFor(note) === 'document' ? openDocument(note, { userInitiated: true }) : openNote(note, { userInitiated: true }));
      },
      onQueryChange: changeCatalogQuery,
      onRefresh: () => void load()
    };
    if (nativeExplorer) nativeExplorer.update(props);
    else nativeExplorer = host.components.mountFileExplorer(nativeExplorerHost, props);
  }
  function validateCatalogNote(note) {
    if (note.sourceReference?.topicId !== topicId || typeof note.sourceReference?.referenceId !== 'string' || typeof note.path !== 'string' || typeof note.revision !== 'string' || !['note', 'document'].includes(sourceKindFor(note))) {
      throw new Error('The exact Note reference is unavailable.');
    }
  }
  function conversationAction(row, conversation, promote) {
    if (!host.connection.canWrite || !topicWritable() || !topicSourceAvailable(topic, 'session')) return;
    const action = element('button', promote ? 'Make Main' : 'Restore');
    action.type = 'button';
    action.style.minBlockSize = '2.75rem';
    action.setAttribute('aria-label', action.textContent + ' · ' + conversation.displayName);
    const pending = catalogGeneration;
    const target = { schemaVersion: 1, logicalOperationId: crypto.randomUUID(), topicId, referenceId: conversation.referenceId, expectedSessionId: conversation.sessionId,
      ...(Number.isSafeInteger(conversation.archivedAt) ? { expectedArchivedAt: conversation.archivedAt } : {}),
      ...(promote ? { expectedRevision: topic.revision } : { expectedTopicRevision: topic.revision }) };
    action.addEventListener('click', async () => {
      if (action.disabled || !host.connection.canWrite || !currentCatalog(pending) || !catalogConversations.includes(conversation) || !topicWritable()) return;
      action.disabled = true;
      try {
        const method = promote ? 'command-center.v1.topics.replace-primary-session' : 'command-center.v1.sessions.reopen';
        const response = await host.request(method, target);
        if (!currentCatalog(pending)) return;
        const result = response?.result ?? response;
        if (!promote && result?.status && result.status !== 'applied') throw new Error('Restore was not confirmed. Refresh to verify the conversation.');
        if (promote) lastConversations.delete(topicId);
        await load();
      } catch (error) {
        if (currentCatalog(pending)) {
          action.disabled = false;
          conversationStatus.textContent = host.redact(error?.message || 'Refresh to verify the conversation.');
        }
      }
    }, { signal });
    row.append(action);
  }

  function renderConversations() {
    const fragment = document.createDocumentFragment();
    const archived = document.createDocumentFragment();
    const names = new Map();
    const sessions = new Map();
    for (const item of catalogConversations) {
      const name = item.displayName.trim().toLowerCase();
      names.set(name, (names.get(name) ?? 0) + 1);
      sessions.set(item.sessionId, (sessions.get(item.sessionId) ?? 0) + 1);
    }
    for (const conversation of catalogConversations) {
      const row = element('li'); row.dataset.referenceId = conversation.referenceId; row.dataset.sessionId = conversation.sessionId; row.style.marginBlock = '2px';
      const suffix = conversation.isPrimary && conversation.displayName !== 'Main' ? ' · Main' : '';
      const duplicate = sessions.get(conversation.sessionId) > 1 || names.get(conversation.displayName.trim().toLowerCase()) > 1;
      if (duplicate) {
        const date = new Date(conversation.lastActivity ?? conversation.updatedAt);
        const activity = Number.isFinite(date.valueOf()) ? date.toLocaleString() : 'Unknown date';
        const count = Number.isSafeInteger(conversation.messageCount) ? ' · ' + conversation.messageCount + ' messages' : '';
        row.append(element('small', 'Possible duplicate · ' + activity + count + ' · ' + conversation.referenceId.slice(-8) + ' '));
      }
      if (conversation.availability || conversation.status === 'closed') {
        const reason = {
          'native-archived': 'Archived in OpenClaw', missing: 'Missing in OpenClaw. Check the original session in Source Recovery.',
          'identity-changed': 'Session identity changed. Verify the original link in Source Recovery.',
          ambiguous: 'Multiple session matches. Verify the assignment in Source Recovery.',
          inaccessible: 'Chat access is disabled. Check the conversation permissions in OpenClaw.',
          unverified: 'Access could not be verified. Check permissions and refresh.',
          'replaced-unavailable': 'Unavailable · Original link retained'
        }[conversation.availability] ?? 'Closed';
        row.append(element('span', conversation.displayName + suffix + ' · ' + reason));
        if (!conversation.availability || conversation.availability === 'native-archived') {
          conversationAction(row, conversation, false);
          archived.append(row);
        } else fragment.append(row);
        continue;
      }
      const button = element('button', conversation.displayName); button.type = 'button'; button.style.minBlockSize = '2.75rem'; button.style.maxInlineSize = '100%'; button.style.whiteSpace = 'normal'; button.style.overflowWrap = 'anywhere'; button.style.textAlign = 'start';
      button.addEventListener('click', () => void openOverviewConversation(conversation), { signal });
      row.append(button, element('span', conversation.isPrimary ? suffix : ' · Linked'));
      if (!conversation.isPrimary && sessions.get(conversation.sessionId) === 1) conversationAction(row, conversation, true);
      if (FIRST_LIVE_FEATURES.conversationPlans && !panel) {
        const plan = element('button', 'Review agreed plan'); plan.type = 'button';
        plan.addEventListener('click', () => {
          if (!presented || !readable()) return;
          planWorkspace?.dispose();
          const originalTopic = topicId;
          planWorkspace = mountConversationPlanWorkspace(planHost, { host, signal, topicId, referenceId: conversation.referenceId, current: () => presented && readable() && topicId === originalTopic });
        }, { signal }); row.append(plan);
      }
      if (!panel) {
        for (const [label, mount, attempts] of [
          ['Review Attention draft', mountAttentionPlanReview, state.attentionPlanAttempts],
          ['Organize Attention cards', mountAttentionOrganization, state.attentionOrganizationAttempts]
        ]) {
          const control = element('button', label); control.type = 'button';
          control.addEventListener('click', () => {
            if (!presented || !readable() || !catalogConversations.includes(conversation)) return;
            planWorkspace?.dispose();
            const originalTopic = topicId;
            planWorkspace = mount(planHost, { host, signal, topicId, conversation, attempts,
              listNotes: () => catalogAllNotes.filter(note => sourceKindFor(note) === 'note' && note.sourceReference?.topicId === originalTopic),
              current: () => presented && readable() && topicId === originalTopic && catalogConversations.includes(conversation),
              resolveConversation: () => navigation.resolve({ topicId: originalTopic,
                referenceId: conversation.referenceId, expectedSessionId: conversation.sessionId }) });
          }, { signal });
          row.append(control);
        }
      }
      fragment.append(row);
    }
    conversations.replaceChildren(fragment);
    archivedList.replaceChildren(archived);
    archiveSummary.textContent = 'Archived conversations (' + archivedList.childElementCount + ')';
    const main = catalogConversations.filter(row => row.isPrimary);
    conversationStatus.textContent = main.length !== 1 ? 'No unique Main conversation. Check the Topic in Source Recovery.'
      : main[0].availability === 'native-archived' || main[0].status === 'closed' ? 'Main is archived. Restore the original in Archived conversations.'
      : main[0].availability ? 'Main is unavailable. Verify its original link before continuing.' : '';
    if (main.length === 1 && (main[0].availability === 'native-archived' || main[0].status === 'closed')) archive.open = true;
  }
  function renderHistories() {
    const fragment = document.createDocumentFragment();
    for (const historyDescriptor of catalogHistories) {
      const row = element('li'); row.dataset.historyId = historyDescriptor.historyId; row.style.marginBlock = '2px';
      const button = element('button', historyDescriptor.title); button.type = 'button'; button.style.minBlockSize = '2.75rem'; button.style.maxInlineSize = '100%'; button.style.whiteSpace = 'normal'; button.style.overflowWrap = 'anywhere'; button.style.textAlign = 'start';
      button.addEventListener('click', () => { if (presented && readable()) host.navigation.openPage({ id: 'histories', params: { topicId, historyId: historyDescriptor.historyId } }); }, { signal });
      row.append(button, element('span', ` · ${historyDescriptor.totalMessages} messages · Read-only`)); fragment.append(row);
    }
    histories.replaceChildren(fragment);
    historyStatus.textContent = catalogHistories.length ? '' : 'No preserved histories in this Topic.';
  }
  function nativeTopicSession() {
    const key = host.sessions.selectedKey;
    return key && host.sessions.rows?.find(row => row.key === key);
  }
  function continueConversation() {
    const currentSession = nativeTopicSession();
    const eligible = catalogConversations.filter(row => row.status === 'open' && !row.availability);
    return eligible.find(row => row.sessionId === currentSession?.sessionId)
      ?? eligible.find(row => row.isPrimary);
  }
  function refreshOverviewChat() {
    if (!overview || !topic) return;
    const available = topicSourceAvailable(topic, 'session') && topicWritable();
    const conversation = available ? continueConversation() : null;
    chat.disabled = !conversation;
    overview.chatDestination(conversation, available);
    const sessionIds = new Set(catalogConversations.map(row => row.sessionId));
    let latestActivity = 0;
    for (const session of host.sessions.rows ?? []) {
      if (sessionIds.has(session.sessionId) && Number.isFinite(session.updatedAt)) latestActivity = Math.max(latestActivity, session.updatedAt);
    }
    const activeAt = new Date(latestActivity);
    overview.describeTopic(topic, latestActivity && !Number.isNaN(activeAt.valueOf()) ? activeAt.toISOString() : undefined);
  }
  async function openOverviewConversation(conversation) {
    if (!conversation || !currentCatalog(catalogGeneration) || !catalogConversations.includes(conversation)
        || conversation.availability || !topicWritable() || !topicSourceAvailable(topic, 'session')) return;
    const openingTopic = topicId;
    reading.abort();
    const pending = ++generation;
    try {
      const opened = await navigation.open({ topicId: openingTopic, referenceId: conversation.referenceId, expectedSessionId: conversation.sessionId });
      if (!host.signal.aborted) lastConversations.set(openingTopic, opened);
      if (current(pending)) refreshOverviewChat();
    } catch (error) { if (current(pending) && error?.name !== 'AbortError') report(error); }
  }
  async function loadConversations(pending) {
    const response = await host.request('command-center.v1.sessions.browse', { schemaVersion: 1, topicId, includeClosed: true });
    if (!currentCatalog(pending)) return null;
    const catalog = response?.result ?? response;
    if (catalog?.topicId !== topicId || !Array.isArray(catalog?.conversations)) throw new Error('The exact Topic Conversations are unavailable.');
    const identities = new Set();
    const active = [];
    for (const row of catalog.conversations) {
      if (typeof row?.referenceId !== 'string' || !row.referenceId.trim() || typeof row.sessionId !== 'string' || !row.sessionId.trim() ||
          typeof row.status !== 'string' || typeof row.isPrimary !== 'boolean') throw new Error('The exact Topic Conversation is unavailable.');
      const identity = JSON.stringify([row.referenceId, row.sessionId]);
      if (identities.has(identity)) throw new Error('The exact Topic Conversation is unavailable.');
      identities.add(identity);
      if (!['open', 'closed'].includes(row.status)) throw new Error('Unknown conversation status.');
      active.push({ referenceId: row.referenceId, sessionId: row.sessionId, isPrimary: row.isPrimary,
        status: row.status, availability: row.availability, updatedAt: row.updatedAt, archivedAt: row.archivedAt, lastActivity: row.lastActivity, messageCount: row.messageCount,
        displayName: typeof row.displayName === 'string' && row.displayName.trim() ? row.displayName : row.isPrimary ? 'Main' : 'Linked Conversation' });
    }
    const primary = active.filter((row) => row.isPrimary);
    if (primary.length > 1) throw new Error('Multiple Main assignments. Verify the Topic in Source Recovery.');
    return [...primary, ...active.filter((row) => !row.isPrimary).sort((left, right) => left.displayName.localeCompare(right.displayName) || left.referenceId.localeCompare(right.referenceId))];
  }
  async function loadHistories(pending) {
    const response = await host.request('command-center.v1.histories.list', { schemaVersion: 1, topicId });
    if (!currentCatalog(pending)) return null;
    const result = response?.result ?? response;
    if (!Array.isArray(result?.histories)) throw new Error('The preserved history catalog is unavailable.');
    const identities = new Set(); const values = [];
    for (const row of result.histories) {
      if (typeof row?.historyId !== 'string' || !/^[a-f0-9]{64}$/u.test(row.historyId) || identities.has(row.historyId) || row.topicId !== topicId || row.readOnly !== true ||
          typeof row.title !== 'string' || !row.title.trim() || !Number.isSafeInteger(row.totalMessages) || row.totalMessages < 0) throw new Error('The exact history association is unavailable.');
      identities.add(row.historyId); values.push({ historyId: row.historyId, title: row.title, totalMessages: row.totalMessages });
    }
    return values.sort((left, right) => left.title.localeCompare(right.title) || left.historyId.localeCompare(right.historyId));
  }
  async function loadCatalog(pending, onFirstPage, onPage) {
    return loadTopicCatalog({
      request: (method, params) => host.request(method, params), topicId,
      current: () => currentCatalog(pending), validate: validateCatalogNote, onFirstPage, onPage
    });
  }
  function presentCatalogPage(offset = 0) {
    // Completing the same immutable catalogue must not detach a first-page
    // control that the user is already reading or navigating by keyboard.
    catalogOffset = offset;
    catalogNotes = catalogAllNotes.slice(offset, offset + topicCatalogPageSize);
    catalogNextOffset = offset + catalogNotes.length < catalogTotal ? offset + catalogNotes.length : null;
    renderNoteTree();
  }
  function renderCatalogPagination(matches) {
    const total = matches?.length ?? catalogTotal;
    const offset = matches ? filterOffset : catalogOffset;
    const end = matches ? Math.min(offset + topicCatalogPageSize, total) : offset + catalogNotes.length;
    const limit = canUseNativeExplorer ? nativeExplorerCompleteCatalogLimit : topicCatalogPageSize;
    notePagination.hidden = matches === null ? !canUseNativeExplorer || total <= limit : total <= limit;
    notePageStatus.hidden = notePagination.hidden;
    notePageStatus.textContent = matches
      ? total ? `Matches ${offset + 1}–${end} of ${total}.` : ''
      : total ? `Notes ${offset + 1}–${end} of ${total}.` : 'No Notes.';
    previousNotes.disabled = offset === 0;
    nextNotes.disabled = matches ? end >= total : catalogNextOffset === null;
  }
  async function loadCatalogPage(offset) {
    if (!presented || !readable() || offset < 0 || offset >= catalogTotal) return;
    if (offset >= catalogAllNotes.length && catalogAllNotes.length < catalogTotal) {
      pendingCatalogOffset = offset;
      notePageStatus.textContent = `Loading Notes ${offset + 1}–${Math.min(offset + topicCatalogPageSize, catalogTotal)} of ${catalogTotal}…`;
      previousNotes.disabled = true;
      nextNotes.disabled = true;
      return;
    }
    pendingCatalogOffset = null;
    presentCatalogPage(offset);
  }
  function showDraft() {
    const draft = selected?.sourceKind === 'note' ? drafts.get(draftKey(selected)) : undefined;
    editing.hidden = !draft;
    const rawEditor = FIRST_LIVE_FEATURES.noteWrite;
    footer.hidden = rawEditor || !!draft?.poolLog;
    if (!draft) return;
    editor.value = draft.text;
    editor.readOnly = !topicWritable() || !topicSourceAvailable(topic, 'note_folder') || !readable();
    save.disabled = editor.readOnly || !host.connection.canWrite || typeof host.httpRequest !== 'function' || !!draft.operation;
    reconcile.hidden = !draft.operation?.unknown;
    reconcile.disabled = !readable() || !host.connection.canWrite || (!draft.poolLog && typeof host.httpRequest !== 'function') || !!draft.operation?.attempt;
    discard.hidden = !!draft.operation || draft.text === draft.baseText;
    noteState.textContent = `${draft.baseRevision} · ${draft.text === draft.baseText ? 'saved' : 'unsaved draft'}${draft.operation ? draft.operation.checking ? ' · checking save outcome…' : draft.operation.unknown ? ` · outcome unknown (${draft.operation.input.logicalOperationId}); check save outcome` : ' · saving…' : ''}${save.disabled && !draft.operation ? ' · writing unavailable' : ''}${draft.error ? ` · ${draft.error}` : ''}`;
  }
  async function openDocument(documentEntry, { userInitiated = false } = {}) {
    suggestion?.reset();
    if (!presented || !readable() || signal.aborted) return;
    navigation.cancel(); reading.abort(); preview?.dispose(); preview = undefined; reading = new AbortController(); const pending = ++generation;
    const readSignal = AbortSignal.any([signal, reading.signal]);
    const descriptor = { topicId, referenceId: documentEntry.sourceReference.referenceId, path: documentEntry.path, observedRevision: documentEntry.revision, sourceKind: 'document' };
    selected = descriptor; refreshCitation(); showDraft(); rememberSelection(userInitiated);
    noteText = ''; renderGeneration += 1; showReaderPath(documentEntry.path);
    content.hidden = false; source.hidden = true; source.textContent = ''; documentAction.hidden = false; documentAction.disabled = false;
    readingMode.hidden = true; sourceMode.hidden = true;
    content.textContent = 'Loading original attachment preview…'; status.textContent = 'Verifying original attachment…';
    try {
      await verifyContext?.();
      if (readSignal.aborted || !current(pending)) return;
      if (userInitiated && !showPanelInMain()) return;
      const result = await readNativeDocument({ signal: readSignal, request: (method, params) => host.request(method, params) }, descriptor, { maxBytes: 20 * 1024 * 1024 });
      if (readSignal.aborted || !current(pending)) return;
      const digest = [...new Uint8Array(await crypto.subtle.digest('SHA-256', await result.bytes.arrayBuffer()))].map(byte => byte.toString(16).padStart(2, '0')).join('');
      await verifyContext?.();
      if (readSignal.aborted || !current(pending)) return;
      if (digest !== descriptor.observedRevision.replace(/^sha256:/u, '')) throw new Error('The original attachment verification failed. Refresh Files.');
      const { mountDocumentPreview } = await import('./document-preview.mjs');
      if (readSignal.aborted || !current(pending)) return;
      const mounted = await mountDocumentPreview(content, { bytes: result.bytes, path: descriptor.path, signal: readSignal,
        beforePublish: async () => { await verifyContext?.(); readSignal.throwIfAborted(); if (!current(pending)) throw new DOMException('Selection changed', 'AbortError'); }
      });
      if (readSignal.aborted || !current(pending)) { mounted.dispose(); return; }
      preview = mounted; announce('Original attachment verified.'); status.title = result.revision;
    } catch (error) {
      if (!readSignal.aborted && current(pending)) {
        content.textContent = `Preview unavailable: ${host.redact(error.message)} Use Download original attachment to retrieve verified bytes.`;
        report(error);
      }
    }
  }
  documentAction.addEventListener('click', () => void (async () => {
    if (!selected || selected.sourceKind !== 'document' || !readable()) return;
    const documentSignal = AbortSignal.any([signal, reading.signal]);
    const pending = generation; const descriptor = { ...selected }; documentAction.disabled = true; status.textContent = `Verifying ${fileName(descriptor.path)}…`;
    try {
      await verifyContext?.();
      if (documentSignal.aborted || !current(pending) || !sameDocumentSelection(selected, descriptor)) return;
      const result = await readNativeDocument({ signal: documentSignal, request: (method, params) => host.request(method, params) }, selected);
      if (documentSignal.aborted || !current(pending) || !sameDocumentSelection(selected, descriptor)) return;
      await verifyContext?.();
      if (documentSignal.aborted || !current(pending) || !sameDocumentSelection(selected, descriptor)) return;
      const digest = [...new Uint8Array(await crypto.subtle.digest('SHA-256', await result.bytes.arrayBuffer()))].map((byte) => byte.toString(16).padStart(2, '0')).join('');
      if (!current(pending) || !sameDocumentSelection(selected, descriptor) || digest !== descriptor.observedRevision.replace(/^sha256:/u, '')) throw new Error('The original attachment verification failed; no download was offered.');
      const url = URL.createObjectURL(result.bytes); documentUrls.add(url);
      const link = element('a'); link.href = url; link.download = fileName(selected.path).replace(/[\\/\x00-\x1f]/g, '_') || 'attachment'; link.hidden = true;
      container.append(link); link.click(); link.remove(); status.textContent = 'Verified original attachment downloaded.';
    } catch (error) { if (!documentSignal.aborted && current(pending)) report(error); }
    finally { if (!documentSignal.aborted && current(pending)) documentAction.disabled = false; }
  })(), { signal });
  async function openNote(note, { discardDraft = false, userInitiated = false } = {}) {
    suggestion?.reset();
    if (!presented || !readable() || signal.aborted) return;
    navigation.cancel();
    reading.abort(); reading = new AbortController();
    preview?.dispose(); preview = undefined;
    const readSignal = AbortSignal.any([signal, reading.signal]);
    const pending = ++generation;
    const descriptor = { topicId, referenceId: note.sourceReference.referenceId, path: note.path, observedRevision: note.revision, sourceKind: 'note' };
    const key = draftKey(descriptor);
    const existing = drafts.get(key); const version = existing?.version;
    selected = descriptor; refreshCitation(); noteText = ''; documentAction.hidden = true; content.replaceChildren(); source.textContent = ''; showReaderPath(note.path, note.displayTitle); showDraft();
    readingMode.hidden = false; sourceMode.hidden = false;
    rememberSelection(userInitiated);
    status.textContent = 'Opening authoritative Note…';
    try {
      await verifyContext?.();
      if (readSignal.aborted || !current(pending)) return;
      const result = await readNativeNote({ signal: readSignal, request: (method, params) => host.request(method, params) }, {
        ...descriptor
      });
      if (readSignal.aborted || !current(pending)) return;
      await verifyContext?.();
      if (readSignal.aborted || !current(pending)) return;
      noteText = result.text; await renderNoteView();
      if (readSignal.aborted || !current(pending)) return;
      if (result.revision === descriptor.observedRevision) verifiedCitation = descriptor;
      refreshCitation();
      if (suggestion && topicWritable()) {
        const target = { referenceId: descriptor.referenceId, path: descriptor.path, revision: result.revision };
        suggestion.offer(() => ({
          host, signal: readSignal, current: () => current(pending) && selected?.referenceId === target.referenceId,
          verifyContext, topic, target, panel: proposalPanel, pointers: state.noteProposalPointers ??= new Map(),
          sources: catalogAllNotes.filter(row => row.sourceReference?.referenceId && row.revision && row.sourceReference.sourceKind !== 'document')
            .map(row => ({ referenceId: row.sourceReference.referenceId, path: row.path, revision: row.revision }))
        }));
      }
      // Read-only browsing must not create a local authoring/operation owner.
      let poolLog = false;
      if (FIRST_LIVE_FEATURES.poolLogWrite && !panel) {
        try { poolLog = !!readPoolLog(result.text); } catch { /* Reading displays malformed log records. */ }
      }
      if (!FIRST_LIVE_FEATURES.noteWrite && !poolLog && !existing?.operation) {
        drafts.delete(key);
        showDraft();
        announce(`Note opened · ${result.revision}`); status.title = result.revision;
        if (userInitiated) {
          if (panel && !showPanelInMain()) return;
          (noteView === 'reading' ? content : source).focus();
        }
        return true;
      }
      let draft = drafts.get(key);
      if (!draft || (!draft.operation && draft.version === version && (discardDraft || draft.text === draft.baseText))) {
        draft = { text: result.text, baseText: result.text, baseRevision: result.revision, path: descriptor.path, version: (draft?.version ?? 0) + 1, operation: null, poolLog };
        drafts.set(key, draft);
      }
      showDraft();
      announce(`Note opened · ${result.revision}`);
      if (userInitiated) (noteView === 'reading' ? content : source).focus();
      return true;
    } catch (error) { if (!readSignal.aborted && current(pending)) report(error); }
  }
  async function load({ focusOnEntry = false } = {}) {
    planWorkspace?.dispose(); planWorkspace = undefined;
    cancel(); const pending = catalogGeneration;
    const readerAtLoad = generation;
    filterOffset = 0;
    back.textContent = activeContext.props?.routineSourceReferenceId === undefined ? 'All Topics' : 'Back to Dashboard';
    clearFind(); findInput.value = ''; findSubmit.disabled = true;
    analysis?.reset();
    searchResults.replaceChildren(); searchStatus.textContent = ''; searchInput.value = '';
    pendingCatalogOffset = null;
    showReaderPath(); status.title = ''; overview?.reset();
    const overviewUnavailable = () => {
      if (!overview) return;
      overview.chatDestination(null, false);
      overview.attention(null, false);
      overview.notes(null);
      overview.conversations(null);
    };
    filter.disabled = true; filterStatus.textContent = '';
    conversationStatus.textContent = ''; historyStatus.textContent = '';
    creation?.dispose(); creation?.form.remove(); creation = undefined;
    noteCreation?.dispose(); noteCreation?.form.remove(); noteCreation = undefined;
    fileTree.clear(); conversations.replaceChildren(); archivedList.replaceChildren(); archive.open = false; histories.replaceChildren(); noteText = ''; renderGeneration += 1; content.replaceChildren(); source.textContent = ''; selected = undefined; refreshCitation(); showDraft(); editing.hidden = true; topic = undefined; chat.disabled = true; catalogAllNotes = []; catalogNotes = []; catalogConversations = []; catalogHistories = [];
    renderFilesSyncStatus(filesSyncStatus);
    if (signal.aborted || !presented) return;
    if (!readable()) { overviewUnavailable(); status.textContent = 'Connect with read access to view Notes.'; renderNativeExplorer(); return; }
    if (typeof topicId !== 'string' || !topicId.trim()) { overviewUnavailable(); status.textContent = 'Select a Topic from All Topics.'; renderNativeExplorer(); return; }
    status.textContent = 'Loading Topic Notes…'; filterStatus.textContent = ''; renderNativeExplorer();
    try {
      const topicResponse = await host.request('command-center.v1.topics.get', { schemaVersion: 1, topicId });
      if (!currentCatalog(pending)) return;
      const verifiedTopic = (topicResponse?.result ?? topicResponse)?.topic;
      if (verifiedTopic?.topicId !== topicId) throw new Error('The exact Topic is unavailable.');
      topic = verifiedTopic;
      analysis?.reset(topic);
      renderFilesSyncStatus(filesSyncStatus, topic.filesSyncStatus);
      // View preferences grant no authority. Every restored selection must also
      // match the newly read catalogue before the ordinary exact reader runs.
      const viewKey = JSON.stringify([topicId, topic.noteFolderReferenceId ?? null]);
      if (!views.has(viewKey)) views.set(viewKey, { folders: new Map(), filePages: new Map(), filter: '', scroll: 0, selected: undefined, browserPath: '' });
      viewState = views.get(viewKey);
      viewState.browserPath ??= '';
      filter.value = viewState.filter;
      heading.textContent = topic.name;
      // A native reconnect can retire the focused form. Give a verified Topic
      // page an entry point only when another control has not claimed focus.
      if (focusOnEntry && !panel && document.activeElement === document.body && document.hasFocus() && back.isConnected) {
        back.focus({ preventScroll: true });
      }
      if (overview) {
        overview.describeTopic(topic);
        if (!topicSourceAvailable(topic, 'session') || topic.lifecycle !== 'active') overview.chatDestination(null, false);
        const showAttention = result => {
          if (!currentCatalog(pending)) return;
          const restore = restoreAttentionFocus;
          restoreAttentionFocus = false;
          overview.attention(result, restore);
        };
        void readTopicAttention(host, topicId).then(showAttention, () => showAttention(null));
      }
      chat.hidden = topic.paraCategory === 'archive';
      for (const action of [finances, cooking, research, supplier]) action.disabled = topic.lifecycle !== 'active';
      if (!panel && topicWritable() && FIRST_LIVE_FEATURES.noteWrite) {
        noteCreation = createNativeNoteCreationForm({ host, state, document, signal, presented: () => presented, getTopic: () => topic });
        creationActions.append(noteCreation.form);
      }
      // The Files surface needs the first catalogue page immediately. Queue it
      // before the independent Conversations and History reads for this Topic.
      const notesCatalog = loadCatalog(pending, firstPage => {
        if (!currentCatalog(pending)) return;
        catalogAllNotes = firstPage.notes;
        planWorkspace?.refreshNotes?.();
        catalogTotal = firstPage.total;
        filter.disabled = false;
        presentCatalogPage(0);
        status.textContent = firstPage.complete ? '' : 'Loading remaining Topic files…';
      }, page => {
        if (!currentCatalog(pending) || page.offset === 0) return;
        catalogAllNotes = page.notes;
        planWorkspace?.refreshNotes?.();
        if (pendingCatalogOffset !== null && pendingCatalogOffset < catalogAllNotes.length) {
          const requestedOffset = pendingCatalogOffset;
          pendingCatalogOffset = null;
          presentCatalogPage(requestedOffset);
        } else if (!canUseNativeExplorer || filter.value.trim()) renderNoteTree();
      });
      // Topic membership owns Session controls; an unavailable Note source must
      // not disable healthy native Chat or Conversation creation.
      // Conversations and Notes have independent authoritative owners. A slow
      // Note Folder must never hide already-resolved native Chat navigation.
      if (!panel && topic.paraCategory === 'archive') renderConversations();
      if (!panel && topic.paraCategory !== 'archive') void loadConversations(pending).then((value) => {
        if (!currentCatalog(pending) || !value) return;
        catalogConversations = value;
        const primary = value.find(row => row.isPrimary);
        const sessionsWritable = topicWritable() && topicSourceAvailable(topic, 'session');
        chat.disabled = !sessionsWritable || !primary || !!primary.availability;
        if (sessionsWritable && primary && (!primary.availability || primary.availability === 'native-archived')) {
          creation = createNativeCreationForm({ host, state, document, signal, presented: () => presented, getTopic: () => topic,
            beginNavigation: () => { reading.abort(); navigation.cancel(); const selection = ++generation; return () => current(selection); },
            captureNavigation: () => { const selection = generation; return () => current(selection); },
            onCreated: async (result, input) => {
              reading.abort(); navigation.cancel(); const selection = ++generation;
              // The verified receipt carries the expected generation. Native
              // resolution still checks the current persisted link before opening Chat.
              if (typeof result.sessionId === 'string' && result.sessionId.trim()) {
                await navigation.open({ topicId: input.topicId, referenceId: result.referenceId, expectedSessionId: result.sessionId });
                return;
              }
              // Older receipt projections may omit the Session ID.
              const response = await host.request('command-center.v1.sessions.browse', { schemaVersion: 1, topicId: input.topicId, includeClosed: false });
              if (!current(selection)) return;
              const catalog = response?.result ?? response;
              const matches = catalog?.conversations?.filter(row => row.referenceId === result.referenceId && row.status === 'open');
              if (catalog?.topicId !== input.topicId || matches?.length !== 1) throw new Error('The exact created Conversation is unavailable; refresh the Topic.');
              await navigation.open({ topicId: input.topicId, referenceId: result.referenceId, expectedSessionId: matches[0].sessionId });
            } });
          creationActions.prepend(creation.form);
        }
        renderConversations();
        overview.conversations(value.filter(row => row.status === 'open' && !row.availability));
        refreshOverviewChat();
      }).catch((error) => {
        if (currentCatalog(pending)) {
          overview.conversations(null);
          refreshOverviewChat();
          conversationStatus.textContent = host.redact(error?.message || 'Topic Conversations are unavailable.');
        }
      });
      if (!panel) void loadHistories(pending).then((value) => {
        if (!currentCatalog(pending) || !value) return;
        catalogHistories = value;
        renderHistories();
      }).catch((error) => {
        if (currentCatalog(pending)) historyStatus.textContent = host.redact(error?.message || 'Preserved history is unavailable.');
      });
      const catalog = await notesCatalog;
      if (!currentCatalog(pending)) return;
      if (!catalog) return;
      catalogAllNotes = catalog.notes;
      findSubmit.disabled = false;
      catalogTotal = catalog.total;
      overview?.notes(catalog.notes);
      const requestedOffset = pendingCatalogOffset;
      pendingCatalogOffset = null;
      const retainedOffset = Number.isSafeInteger(requestedOffset) ? requestedOffset : catalogOffset;
      presentCatalogPage(retainedOffset >= 0 && retainedOffset < catalogTotal ? retainedOffset : 0);
      // A delayed catalog may populate Files, but cannot take back navigation
      // from a newer reader selection or an explicit native Chat handoff.
      if (!current(readerAtLoad)) return;
      // The folder tree begins collapsed. Direct selection and filtering may
      // temporarily reveal only the ancestors needed for that exact result.
      status.textContent = catalogTotal ? '' : 'No Notes or filed attachments in this Topic.';
      const requested = sourceRequest(activeContext.props);
      const requestedKey = sourceRequestKey(activeContext.props);
      const { attentionNoteReferenceId, attentionNoteRevision, attentionNoteHeading } = activeContext.props ?? {};
      if (attentionNoteReferenceId !== undefined && requestedKey !== handledSourceRequest) {
        handledSourceRequest = requestedKey;
        const matches = catalogAllNotes.filter(note => note.sourceReference?.topicId === topicId &&
          note.sourceReference.referenceId === attentionNoteReferenceId && note.revision === attentionNoteRevision && sourceKindFor(note) === 'note');
        if (matches.length !== 1) { status.textContent = 'The Note revision linked to this plan is unavailable.'; return; }
        noteView = 'reading';
        if (await openNote(matches[0], { userInitiated: true }) && currentCatalog(pending) &&
            selected?.referenceId === attentionNoteReferenceId && selected?.observedRevision === attentionNoteRevision && typeof attentionNoteHeading === 'string') {
          const { focusReadOnlyMarkdownHeading } = await import('./note-render.mjs');
          if (!currentCatalog(pending) || selected?.referenceId !== attentionNoteReferenceId || selected?.observedRevision !== attentionNoteRevision) return;
          if (!focusReadOnlyMarkdownHeading(content, noteText, attentionNoteHeading)) {
            status.textContent = `Linked section: ${attentionNoteHeading}. The exact Note is open.`;
          }
        }
        return;
      }
      const routineReference = activeContext.props?.routineSourceReferenceId;
      const poolLogReference = activeContext.props?.poolLogSourceReferenceId;
      const currentNoteReference = poolLogReference ?? routineReference;
      if (!requested && currentNoteReference !== undefined && requestedKey !== handledSourceRequest) {
        handledSourceRequest = requestedKey;
        const matches = typeof currentNoteReference === 'string' && currentNoteReference.trim() && currentNoteReference.length <= 500
          ? catalogAllNotes.filter(note => note.sourceReference?.topicId === topicId && note.sourceReference.referenceId === currentNoteReference && sourceKindFor(note) === 'note') : [];
        if (matches.length === 1) await openNote(matches[0], { userInitiated: true });
        else status.textContent = poolLogReference === undefined ? 'The routine’s Note is unavailable in this Topic.' : 'The linked Pool Log Note is unavailable in this Topic.';
        return;
      }
      if (requested && requestedKey !== handledSourceRequest) {
        handledSourceRequest = requestedKey;
        if (requested.invalid) {
          status.textContent = 'The requested evidence source is invalid. Select a file from the authorized catalog.';
          return;
        }
        const matches = catalogAllNotes.filter(note => ['note', 'document'].includes(sourceKindFor(note)) && note.path === requested.path && note.sourceReference?.referenceId === requested.referenceId);
        if (matches.length !== 1) {
          status.textContent = 'The exact evidence source is no longer available in this Topic. Select the current original from Files if appropriate.';
          return;
        }
        if (matches[0].revision !== requested.evidenceSourceVersion) {
          viewState.selected = undefined;
          status.textContent = `The evidence used source version ${requested.evidenceSourceVersion}; the current original is ${matches[0].revision}. It was not opened as the earlier evidence.`;
          if (sourceKindFor(matches[0]) === 'note') {
            const currentNote = matches[0];
            const openCurrent = element('button', 'Open current Note'); openCurrent.type = 'button';
            openCurrent.addEventListener('click', () => {
              if (!currentCatalog(pending)) return;
              void openNote(currentNote, { userInitiated: true }).then(opened => {
                if (opened && currentCatalog(pending)) status.textContent = `Opened the current Note at ${currentNote.revision}. The earlier evidence used ${requested.evidenceSourceVersion}; this is a later revision.`;
              });
            }, { signal });
            status.append(' ', openCurrent);
          }
          return;
        }
        if (sourceKindFor(matches[0]) === 'note') await openNote(matches[0], { userInitiated: true });
        else await openDocument(matches[0], { userInitiated: true });
        return;
      }
      const prior = viewState.selected;
      const restore = prior && catalogAllNotes.find(note => note.path === prior.path && note.sourceReference.referenceId === prior.referenceId);
      const alreadySelected = restore && selected?.path === restore.path && selected?.referenceId === restore.sourceReference.referenceId
        && selected?.sourceKind === sourceKindFor(restore);
      if (restore) {
        if (!alreadySelected) {
          if (sourceKindFor(restore) === 'note') await openNote(restore);
          else await openDocument(restore);
        }
      } else if (prior) { viewState.selected = undefined; }
    } catch (error) {
      if (currentCatalog(pending)) {
        if (!topic) overviewUnavailable();
        else overview?.notes(null);
        clearFind(); findSubmit.disabled = true;
        catalogAllNotes = []; catalogTotal = 0; fileTree.clear(); presentCatalogPage(0);
        planWorkspace?.refreshNotes?.();
        filter.disabled = true; filterStatus.textContent = '';
        report(error);
      }
    }
  }
  async function saveNote({ reconcileOnly = false, poolLogEntry } = {}) {
    if (!selected || !presented || !readable() || !host.connection.canWrite || (!reconcileOnly && (!topicWritable() || !topicSourceAvailable(topic, 'note_folder')))) return;
    const descriptor = { ...selected }; const key = draftKey(descriptor); const draft = drafts.get(key);
    if (!draft || (reconcileOnly ? !draft.operation?.unknown || draft.operation.attempt : draft.operation)) return;
    const poolWrite = !!poolLogEntry || (reconcileOnly && draft.operation.input.action === 'notes.pool-log.edit');
    if (poolWrite ? !FIRST_LIVE_FEATURES.poolLogWrite : !FIRST_LIVE_FEATURES.noteWrite) return;
    if (draft.path !== descriptor.path) { noteState.textContent = 'The Note moved while this draft was open. Source Recovery is required before saving.'; return; }
    const pending = generation;
    const focusControl = reconcileOnly ? reconcile : save;
    const restoreSaveFocus = document.activeElement === focusControl;
    try {
      const compact = !!poolLogEntry && typeof host.httpRequest !== 'function';
      let contentFields;
      if (compact) {
        const bytes = new TextEncoder().encode(draft.text);
        if (bytes.length > 8 * 1024 * 1024 + 1) throw new Error('The Note exceeds the supported 8 MiB content limit.');
        const digest = await crypto.subtle.digest('SHA-256', bytes);
        if (!current(pending) || !host.connection.canWrite || draftKey(selected) !== key) return;
        const hex = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
        contentFields = { poolLogEntry, contentRevision: 'sha256:' + hex };
      } else if (!reconcileOnly) {
        contentFields = { contentBase64: encodeNoteText(draft.text), ...(poolWrite ? { poolLogEntryId: poolLogEntry.id } : {}) };
      }
      const operation = reconcileOnly ? draft.operation : beginNativeNoteOperation(state, key, draft, {
        schemaVersion: 1, action: poolWrite ? 'notes.pool-log.edit' : 'notes.edit', topicId, referenceId: descriptor.referenceId,
        path: draft.path, expectedRevision: draft.baseRevision,
        expectedTopicRevision: topic.revision, logicalOperationId: crypto.randomUUID(), ...contentFields
      });
      if (restoreSaveFocus) noteState.focus();
      const settlement = settleNativeNoteOperation({ state, key, draft, operation, host, signal: AbortSignal.any([signal, writing.signal]), reconcile: reconcileOnly });
      showDraft();
      const receipt = await settlement;
      if (!receipt || !current(pending) || !selected || draftKey(selected) !== key) return;
      const { result } = receipt; const input = operation.input;
      for (const note of catalogAllNotes) {
        if (receipt.status === 'applied' && note.sourceReference?.topicId === input.topicId && note.sourceReference?.referenceId === input.referenceId && note.path === input.path) note.revision = result.revision;
      }
      if (receipt.status === 'applied') {
        planWorkspace?.refreshNotes?.();
        clearFind();
        selected.observedRevision = result.revision;
        verifiedCitation = undefined;
        noteText = receipt.text;
        renderNoteView();
      }
      else if (poolWrite && draft.text === receipt.text) { draft.text = draft.baseText; draft.version++; }
      showDraft(); status.textContent = receipt.status === 'applied' ? 'Note saved.' : 'Save was not applied; no write was retried.';
      return receipt;
    } catch (error) {
      draft.error = host.redact(error.message);
      if (current(pending) && selected && draftKey(selected) === key) showDraft();
    } finally {
      const target = !focusControl.hidden && !focusControl.disabled ? focusControl : poolWrite ? content : save;
      if (current(pending) && selected && draftKey(selected) === key && restoreSaveFocus && document.activeElement === noteState && !target.disabled) target.focus();
    }
  }
  async function savePoolEntry(descriptor, entry) {
    if (selected !== descriptor || !presented || !readable() || !host.connection.canWrite
      || !topicWritable() || !topicSourceAvailable(topic, 'note_folder')) throw new Error('The Pool Log is no longer writable.');
    const draft = drafts.get(draftKey(descriptor));
    if (!draft?.poolLog || draft.operation || draft.text !== draft.baseText || draft.baseText !== noteText) {
      throw new Error('Resolve the current Note draft or check the outstanding save before logging another entry.');
    }
    const next = writePoolLogEntry(draft.baseText, entry);
    draft.text = next;
    draft.version++;
    const receipt = await saveNote({ poolLogEntry: entry });
    if (receipt?.status === 'applied') { content.focus(); return; }
    if (!draft.operation && draft.text === next && draft.baseText !== next) { draft.text = draft.baseText; draft.version++; showDraft(); }
    throw new Error(draft.error || 'The log entry has not been confirmed.');
  }
  async function createPoolFollowUp(descriptor, entry) {
    const available = () => selected === descriptor && presented && !signal.aborted && readable() && host.connection.canWrite && topicWritable();
    if (!available() || !readPoolLog(noteText)?.entries.some(item => item.id === entry.id)) throw new Error('The selected Pool Log entry is unavailable.');
    const href = host.navigation.pageHref({ id: 'topic', params: {
      topicId: descriptor.topicId, poolLogSourceReferenceId: descriptor.referenceId, poolLogEntryId: entry.id
    } }, { preserveSearch: false });
    const source = new URL(href, document.location.href);
    if (source.origin !== document.location.origin || !['https:', 'http:'].includes(source.protocol) || source.username || source.password
      || source.searchParams.get('p.poolLogEntryId') !== entry.id || source.searchParams.get('p.poolLogSourceReferenceId') !== descriptor.referenceId) {
      throw new Error('The host did not provide a valid link to this Pool Log entry.');
    }
    const input = { schemaVersion: 1, topicId: descriptor.topicId, referenceId: descriptor.referenceId, path: descriptor.path,
      expectedRevision: descriptor.observedRevision, poolLogEntryId: entry.id, sourceUrl: source.href, logicalOperationId: entry.id };
    let timeout;
    try {
      const expiry = new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error('Workboard confirmation timed out.')), 30_000); });
      const response = await Promise.race([expiry, host.request('command-center.v1.pool-log.restock', input)]);
      if (typeof response?.result?.cardId !== 'string' || !response.result.cardId) {
        throw new Error('Workboard did not confirm the linked card. Try the same action again to check.');
      }
    } finally { clearTimeout(timeout); }
  }
  async function reloadNote(discardDraft = false) {
    if (!selected || !presented || !readable()) return;
    navigation.cancel(); reading.abort();
    const descriptor = { ...selected }; const pending = ++generation; const key = draftKey(descriptor);
    status.textContent = 'Finding the exact authoritative Note…';
    try {
      let pageOffset = 0; let pageCursor;
      for (;;) {
        const response = await host.request('command-center.v1.notes.browse', { schemaVersion: 1, topicId: descriptor.topicId, offset: pageOffset, limit: 100, includeDocuments: true, ...(pageCursor ? { cursor: pageCursor } : {}) });
        if (!current(pending) || !selected || draftKey(selected) !== key) return;
        const catalog = response?.result ?? response;
        if (!Array.isArray(catalog?.notes) || catalog.offset !== pageOffset) throw new Error('The authoritative Note catalog is unavailable.');
        const matches = catalog.notes.filter((note) => note.sourceReference?.topicId === descriptor.topicId && note.sourceReference?.referenceId === descriptor.referenceId);
        if (matches.length === 1) { await openNote(matches[0], { discardDraft }); return; }
        if (matches.length > 1 || !catalog.hasMore) throw new Error('The exact Note is unavailable. Your draft is retained.');
        if (!Number.isSafeInteger(catalog.nextOffset) || catalog.nextOffset <= pageOffset || typeof catalog.cursor !== 'string') throw new Error('The authoritative Note catalog is incomplete.');
        pageOffset = catalog.nextOffset; pageCursor = catalog.cursor;
      }
    } catch (error) { if (current(pending) && selected && draftKey(selected) === key) report(error); }
  }
  editor.addEventListener('input', () => {
    const draft = selected && drafts.get(draftKey(selected)); if (!draft) return;
    draft.text = editor.value; draft.version++; showDraft();
  }, { signal });
  editor.addEventListener('keydown', (event) => { if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') { event.preventDefault(); void saveNote(); } }, { signal });
  save.addEventListener('click', () => void saveNote(), { signal });
  reconcile.addEventListener('click', () => void saveNote({ reconcileOnly: true }), { signal });
  reload.addEventListener('click', () => void reloadNote(), { signal });
  discard.addEventListener('click', () => void reloadNote(true), { signal });
  filter.addEventListener('input', () => changeCatalogQuery(filter.value), { signal });
  let finding;
  function clearFind() {
    finding?.abort(); finding = undefined;
    findStatus.textContent = ''; findResults.replaceChildren();
  }
  findInput.addEventListener('input', clearFind, { signal });
  findNotes.addEventListener('toggle', () => { if (!findNotes.open) clearFind(); }, { signal });
  findForm.addEventListener('submit', async event => {
    event.preventDefault(); clearFind();
    const query = findInput.value.trim().normalize('NFC').toLowerCase();
    const pending = catalogGeneration;
    if (!FIRST_LIVE_FEATURES.noteRead || !query || findSubmit.disabled || !currentCatalog(pending) || topic?.topicId !== topicId) return;
    const notes = (catalogMatches() ?? catalogAllNotes).filter(note =>
      sourceKindFor(note) === 'note' && note.sourceReference?.topicId === topicId);
    finding = new AbortController();
    const scope = AbortSignal.any([signal, finding.signal]);
    const live = () => !scope.aborted && currentCatalog(pending);
    const results = [];
    let checked = 0;
    for (const note of notes.slice(0, 20)) {
      findStatus.textContent = 'Checking saved Notes…';
      const descriptor = { topicId, referenceId: note.sourceReference.referenceId, path: note.path,
        observedRevision: note.revision, sourceKind: 'note' };
      try {
        const { text } = await readNativeNote({ signal: scope, request: (method, params) => host.request(method, params) }, descriptor);
        if (!live()) return;
        let matches = 0, open = 0, done = 0;
        for (const line of text.split(/\r?\n/u)) {
          if (!line.normalize('NFC').toLowerCase().includes(query)) continue;
          matches++;
          const mark = /^\s*[-*+]\s+\[([ xX])\]\s/u.exec(line);
          if (mark?.[1] === ' ') open++;
          else if (mark) done++;
        }
        checked++;
        if (!matches) continue;
        const row = element('li');
        const button = element('button', note.path); button.type = 'button';
        button.style.overflowWrap = 'anywhere'; button.style.whiteSpace = 'normal';
        button.onclick = () => {
          if (!live() || note.revision !== descriptor.observedRevision) return;
          clearFind();
          void openNote(note, { userInitiated: true });
        };
        row.append(button, element('span', ' · Matching lines ' + matches + ' · Unchecked ' + open + ' · Checked ' + done));
        results.push(row);
      } catch {
        if (!live()) return;
        findStatus.textContent = 'A Note changed or is unavailable. Refresh the Topic and try again.';
        return;
      }
    }
    findResults.replaceChildren(...results);
    findStatus.textContent = 'Checked ' + checked + ' of ' + notes.length + ' Notes. Matches in ' + results.length + '.'
      + (checked < notes.length ? ' Partial results. Narrow the filename filter.' : '');
  }, { signal });
  searchInput.addEventListener('input', () => {
    searchGeneration++;
    searchResults.replaceChildren();
    searchStatus.textContent = '';
  }, { signal });
  searchForm.addEventListener('submit', (event) => {
    event.preventDefault();
    if (!FIRST_LIVE_FEATURES.search || !presented || !readable() || !topic || !searchInput.value.trim()) return;
    const selectedTopicId = topicId; const pending = ++searchGeneration;
    searchResults.replaceChildren();
    searchStatus.textContent = 'Searching…';
    void host.request('command-center.v1.search.query', { schemaVersion: 1, topicId: selectedTopicId, query: searchInput.value.trim(), limit: 50 }).then((response) => {
      if (pending !== searchGeneration || selectedTopicId !== topicId || !presented || !readable()) return;
      const grouped = response?.result ?? response;
      if (grouped?.topicId !== selectedTopicId) throw new Error('Search returned a different Topic.');
      renderGroupedSearchResults(searchResults, grouped, {
        openNote: (descriptor) => {
          if (descriptor?.kind !== 'note' || descriptor.topicId !== topicId || typeof descriptor.referenceId !== 'string' || typeof descriptor.path !== 'string' || typeof descriptor.observedRevision !== 'string') return;
          void openNote({ path: descriptor.path, revision: descriptor.observedRevision, sourceReference: { referenceId: descriptor.referenceId } }, { userInitiated: true });
        },
        openConversation: (descriptor) => {
          if (descriptor?.kind !== 'conversation' || descriptor.topicId !== topicId || typeof descriptor.referenceId !== 'string' || typeof descriptor.sessionId !== 'string' || typeof descriptor.sessionKey !== 'string') return;
          void navigation.open({ topicId, referenceId: descriptor.referenceId, expectedSessionId: descriptor.sessionId, expectedSessionKey: descriptor.sessionKey }).catch(report);
        }
      });
      searchStatus.textContent = `${grouped.notes.results.length} Notes · ${grouped.conversations.results.length} Conversations`;
    }).catch((error) => { if (pending === searchGeneration) searchStatus.textContent = host.redact(error?.message || 'Search is unavailable.'); });
  }, { signal });
  function changeCatalogPage(direction) {
    const matches = catalogMatches();
    if (matches) {
      const offset = filterOffset + direction * topicCatalogPageSize;
      if (offset >= 0 && offset < matches.length) {
        filterOffset = offset;
        renderNoteTree(matches, { resetPosition: true });
      }
    } else {
      const offset = direction < 0 ? Math.max(0, catalogOffset - topicCatalogPageSize) : catalogNextOffset;
      if (offset !== null) void loadCatalogPage(offset);
    }
  }
  previousNotes.addEventListener('click', () => changeCatalogPage(-1), { signal });
  nextNotes.addEventListener('click', () => changeCatalogPage(1), { signal });
  function setFilesVisible(visible) {
    files.hidden = !visible; notesWorkspace.toggleAttribute('data-files-hidden', !visible);
    reader.hidden = compact && visible;
    toggleFiles.textContent = visible ? 'Hide Files' : 'Show Files'; toggleFiles.setAttribute('aria-expanded', String(visible));
  }
  let measuredLayout = false;
  const resize = new ResizeObserver(entries => {
    // Native Files is a retained host pane: its default width is narrower
    // than the legacy page breakpoint, but it must remain available beside
    // the selected document. Compact swapping is only for the legacy tree.
    const next = !canUseNativeExplorer && entries[0].contentRect.width < 480;
    const initialLayout = !measuredLayout;
    measuredLayout = true;
    if (next === compact) return;
    compact = next; notesWorkspace.toggleAttribute('data-compact', compact);
    const movingFocus = files.contains(document.activeElement) || reader.contains(document.activeElement);
    const requested = sourceRequest(activeContext.props);
    const selectedEvidence = selected && requested?.path === selected.path &&
      requested.referenceId === selected.referenceId && requested.evidenceSourceVersion === selected.observedRevision;
    const selectedPoolLog = selected && (
      activeContext.props?.routineSourceReferenceId === selected.referenceId ||
      activeContext.props?.poolLogSourceReferenceId === selected.referenceId
    );
    setFilesVisible(!compact || !selected || (initialLayout && !selectedEvidence && !selectedPoolLog));
    if (movingFocus) toggleFiles.focus({ preventScroll: true });
  });
  resize.observe(notesWorkspace);
  toggleFiles.addEventListener('click', () => setFilesVisible(files.hidden), { signal });
  focusFiles.addEventListener('click', () => {
    setFilesVisible(true);
    const nativeSearch = nativeExplorerHost.querySelector('input[type="search"]');
    (nativeSearch ?? filter).focus({ preventScroll: true });
  }, { signal });
  focusReader.addEventListener('click', () => {
    if (reader.hidden) setFilesVisible(false);
    (source.hidden ? content : source).focus({ preventScroll: true });
  }, { signal });
  copyCitation.addEventListener('click', () => void (async () => {
    if (!citationIsCurrent() || copyCitation.getAttribute('aria-disabled') === 'true') return;
    const descriptor = verifiedCitation;
    const target = exactTopicSourcePage({
      topicId: descriptor.topicId, sourceReferenceId: descriptor.referenceId,
      sourcePath: descriptor.path, evidenceSourceVersion: descriptor.observedRevision
    });
    copyCitation.setAttribute('aria-disabled', 'true');
    try {
      const href = target && host.navigation?.pageHref?.(target, { preserveSearch: false });
      if (typeof href !== 'string' || !href) throw new Error('Citation route unavailable');
      const url = new URL(href, document.location.href);
      if (url.origin !== document.location.origin || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash) {
        throw new Error('Citation route unavailable');
      }
      await document.defaultView.navigator.clipboard.writeText(fileName(descriptor.path) + '\n' + url.href);
      if (citationIsCurrent() && verifiedCitation === descriptor) announce('Note citation copied.');
    } catch {
      if (citationIsCurrent() && verifiedCitation === descriptor) announce('The Note citation could not be copied.');
    } finally {
      copyCitation.removeAttribute('aria-disabled');
    }
  })(), { signal });
  readingMode.addEventListener('click', () => { noteView = 'reading'; renderNoteView(); }, { signal });
  sourceMode.addEventListener('click', () => { noteView = 'source'; renderNoteView(); }, { signal });
  back.addEventListener('click', () => { cancel(); host.navigation.openPage({ id: activeContext.props?.routineSourceReferenceId === undefined ? 'topics' : 'attention' }); }, { signal });
  for (const [button, id] of [[finances, 'finances'], [cooking, 'cooking'], [research, 'research'], [supplier, 'supplier-requests']]) button.addEventListener('click', () => {
    if (!presented || !readable() || topic?.topicId !== topicId || topic.lifecycle !== 'active') return;
    cancel();
    host.navigation.openPage({ id, params: { topicId } });
  }, { signal });
  refresh.addEventListener('click', () => void load(), { signal });
  chat.addEventListener('click', () => void openOverviewConversation(continueConversation()), { signal });
  let connected = readable();
  const unsubscribeDraft = subscribeNativeState(state, () => { if (!signal.aborted && presented && selected) showDraft(); });
  const unsubscribe = host.subscribe(() => {
    suggestion?.sync();
    analysis?.sync();
    creation?.sync();
    noteCreation?.sync();
    if (!host.connection.canWrite) { writing.abort(); writing = new AbortController(); }
    if (connected !== readable()) {
      connected = readable();
      void load({ focusOnEntry: connected });
    } else { showDraft(); refreshOverviewChat(); }
  });
  void load({ focusOnEntry: true });
  return {
    async openFiledDocument(document) {
      if (!document || typeof document.referenceId !== 'string' || typeof document.path !== 'string' || typeof document.revision !== 'string') throw new Error('The exact filed document is unavailable.');
      await load();
      const entry = { path: document.path, revision: document.revision, sourceKind: 'document', sourceReference: { topicId, referenceId: document.referenceId, sourceKind: 'document' } };
      validateCatalogNote(entry);
      await openDocument(entry, { userInitiated: true });
    },
    update(next) {
      const sourceChanged = sourceRequestKey(activeContext.props) !== sourceRequestKey(next.props) || activeContext.props.returnTo !== next.props.returnTo;
      if (activeContext.props.returnTo !== next.props.returnTo) restoreAttentionFocus = next.props.returnTo === 'needs-you';
      if (conversationDetails && next.props.returnTo === 'organize-attention') conversationDetails.open = true;
      activeContext = next;
      if (topicId === next.props.topicId && presented === next.presented && !sourceChanged) return;
      topicId = next.props.topicId; presented = next.presented; void load();
    },
    focus() {
      if (!panel) { back.focus(); return; }
      const nativeSearch = nativeExplorerHost.querySelector('input[type="search"]');
      (nativeSearch ?? (selected ? (noteView === 'reading' ? content : source) : refresh)).focus();
    },
    dispose() { resize.disconnect(); cancel(); clearDocumentUrls(); nativeExplorer?.dispose(); creation?.dispose(); noteCreation?.dispose(); lifetime.abort(); disposeReader(); overview?.dispose(); unsubscribe(); unsubscribeDraft(); container.replaceChildren(); }
  };
}
