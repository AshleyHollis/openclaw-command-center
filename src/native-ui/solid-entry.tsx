/** @jsxImportSource @solidjs/web */
import { render } from '@solidjs/web';
import type { ControlUiView } from 'openclaw/plugin-sdk/control-ui';
import { mountAttentionPage, mountPlannerPage } from './attention-page.mjs';
import type { intakeCoverageView } from './intake-coverage.mjs';
import { mountHistoryPage, unavailableAttachmentText } from './history-page.mjs';
import { mountTopicPage } from './topic-page.mjs';
import { createNativePlugin, mountTopics } from './registration.mjs';

function mountTitle(container: HTMLElement, title: { eyebrow: string; heading: string; subtitle: string }) {
  return render(() => (
    <>
      <p class="cc-eyebrow">{title.eyebrow}</p>
      <h1>{title.heading}</h1>
      <p class="cc-subtitle">{title.subtitle}</p>
    </>
  ), container);
}

type ActivityRow = {
  heading: string;
  summary: string;
  actionLabel?: string;
  focusIdentity?: string;
  open?: (button: HTMLButtonElement) => Promise<void>;
};

function mountActivity(container: HTMLElement, rows: ActivityRow[]) {
  return render(() => (
    <>
      <h2>Recent Activity</h2>
      {rows.map(row => (
        <article class="cc-activity-card">
          <h3>{row.heading}</h3>
          <p>{row.summary}</p>
          {row.open && (
            <button type="button" data-focus-identity={row.focusIdentity} onClick={event => void row.open?.(event.currentTarget)}>
              {row.actionLabel}
            </button>
          )}
        </article>
      ))}
    </>
  ), container);
}

type CoverageView = ReturnType<typeof intakeCoverageView>;
type CoverageTarget = CoverageView['rows'][number]['sources'][number]['outcomes'][number]['target'];

function mountCoverage(container: HTMLElement, view: CoverageView, open: (target: CoverageTarget, button: HTMLButtonElement) => Promise<void>) {
  return render(() => (
    <>
      <h3>Intake coverage</h3>
      {!view.rows.length && <p>{view.unknownCoverage}</p>}
      {view.rows.map(row => (
        <article class="cc-coverage-card">
          <h4>{row.heading}</h4>
          {row.paragraphs.map(text => <p>{text}</p>)}
          {row.counts && <p class="cc-coverage-note">{row.counts}</p>}
          {!!row.sources.length && (
            <details>
              <summary>{row.recentLabel}</summary>
              {row.sources.map(source => (
                <div class="cc-coverage-source">
                  <strong>{source.heading}</strong>
                  <p>{source.summary}</p>
                  {source.checkpoint && (
                    <details>
                      <summary>Technical source checkpoint</summary>
                      <code>{source.checkpoint}</code>
                    </details>
                  )}
                  {source.enumeration && <p>{source.enumeration}</p>}
                  <ul>
                    {source.outcomes.map(outcome => (
                      <li>
                        <span>{outcome.summary}</span>
                        {outcome.actionLabel && (
                          <button type="button" data-focus-identity={outcome.focusIdentity} onClick={event => void open(outcome.target, event.currentTarget)}>
                            {outcome.actionLabel}
                          </button>
                        )}
                      </li>
                    ))}
                  </ul>
                </div>
              ))}
            </details>
          )}
        </article>
      ))}
      <p class="cc-coverage-note">{view.coverageNote}</p>
    </>
  ), container);
}

type HistoryRow = { historyId: string; title: string; totalMessages: number };
type HistoryFile = { filename: string };
type HistoryRowMessage = {
  author: string;
  timestamp: string;
  text: string;
  details: string;
  embedText: string[];
  unavailableCount: number;
  attachments: { file: HistoryFile; caption?: string }[];
  original: unknown;
  senderControl?: HTMLElement;
};

function mountHistoryCatalog(container: HTMLElement, rows: HistoryRow[], open: (historyId: string) => void) {
  return render(() => rows.map(history => (
    <li>
      <button type="button" onClick={() => open(history.historyId)}>Read {history.title}</button>
      {' · '}{history.totalMessages} messages
    </li>
  )), container);
}

function mountHistoryMessages(container: HTMLElement, rows: HistoryRowMessage[], read: (message: unknown, file: HistoryFile) => void) {
  return render(() => rows.map(message => (
    <article dir="auto" style={{ 'overflow-wrap': 'anywhere' }}>
      <h2>{message.author}</h2>
      <time dateTime={message.timestamp}>{message.timestamp}</time>
      <pre style={{ 'white-space': 'pre-wrap', 'font-family': 'inherit' }}>{message.text}</pre>
      {message.senderControl}
      {message.embedText.map(text => <p>{text}</p>)}
      {message.unavailableCount > 0 && <p>{unavailableAttachmentText(message.unavailableCount)}</p>}
      {message.attachments.map(({ file, caption }) => (
        <>
          {caption && <p>{caption}</p>}
          <button type="button" onClick={() => read(message.original, file)}>Download {file.filename}</button>
        </>
      ))}
      <details>
        <summary>Original message and provenance</summary>
        <pre style={{ 'white-space': 'pre-wrap' }}>{message.details}</pre>
      </details>
    </article>
  )), container);
}

type HistoryChrome = NonNullable<NonNullable<Parameters<typeof mountHistoryPage>[2]>['mountHistoryChrome']>;
const mountHistoryChrome: HistoryChrome = (container, controls) => render(() => (
  <>
    <header>
      {controls.title}
      {controls.notice}
      <div role="group" aria-label="History navigation">{controls.all}{controls.refresh}</div>
    </header>
    {controls.status}
    {controls.catalog}
    {controls.messages}
    <nav aria-label="History pages">{controls.previous}{controls.next}</nav>
    {controls.downloads}
  </>
), container);
const mountHistory: ControlUiView = (container, context) => mountHistoryPage(container, context, { mountHistoryCatalog, mountHistoryMessages, mountHistoryChrome });

type TopicDirectoryRow = {
  name: string;
  canChat: boolean;
  setup?: HTMLElement;
  expanded: boolean;
  remember: (role: string, element: HTMLElement) => void;
  openChat: () => void;
  openNotes: () => void;
  toggleOptions: (element: HTMLDetailsElement) => void;
};

function mountTopicDirectory(container: HTMLElement, groups: { heading: string; rows: TopicDirectoryRow[] }[], recovery: { name: string }[]) {
  return render(() => (
    <>
      {groups.map(group => (
        <>
          <h2>{group.heading}</h2>
          <ul>
            {group.rows.map(topic => (
              <li>
                <div class="cc-topic-row">
                  <button type="button" class="cc-topic-title" aria-label={'Open ' + topic.name + ' in Chat'} disabled={!topic.canChat}
                    ref={button => topic.remember('chat', button)} onClick={topic.openChat}>{topic.name}</button>
                  <button type="button" aria-label={'View Notes for ' + topic.name} ref={button => topic.remember('notes', button)}
                    onClick={topic.openNotes}>Notes</button>
                  {topic.setup && (
                    <details open={topic.expanded} onToggle={event => topic.toggleOptions(event.currentTarget)}>
                      <summary aria-label={'More options for ' + topic.name} ref={summary => topic.remember('more', summary)}>More</summary>
                      {topic.setup}
                    </details>
                  )}
                </div>
                {!topic.canChat && ' — Source Recovery required'}
              </li>
            ))}
          </ul>
        </>
      ))}
      {!!recovery.length && (
        <>
          <h2>Source Recovery</h2>
          <ul>{recovery.map(topic => <li>{topic.name} — Source Recovery required.</li>)}</ul>
        </>
      )}
    </>
  ), container);
}

const mountTopicsPage = (container: Parameters<ControlUiView>[0], context: Parameters<ControlUiView>[1], state: Parameters<typeof mountTopics>[2], readInitialTopics: Parameters<typeof mountTopics>[4]) =>
  mountTopics(container, context, state, mountTopicDirectory, readInitialTopics);

type IntakeReceiptRow = {
  summary: string;
  metadata: string;
  reason: string;
  inspect: HTMLButtonElement;
  detail: HTMLElement;
};

function mountIntakeRows(container: HTMLUListElement, rows: IntakeReceiptRow[]) {
  return render(() => rows.map(row => (
    <li class="cc-coverage-source">
      <strong>{row.summary}</strong>
      <p>{row.metadata}</p>
      <p>{row.reason}</p>
      {row.inspect}
      {row.detail}
    </li>
  )), container);
}

function renderTopicOverview(root: HTMLElement, controls: {
  info: HTMLElement;
  chat: HTMLButtonElement;
  chatDestination: HTMLElement;
  attentionStatus: HTMLElement;
  review: HTMLButtonElement;
  recentStatus: HTMLElement;
  changes: HTMLUListElement;
}) {
  return render(() => (
    <>
      {controls.info}
      <div class="topic-overview-start">
        <div>{controls.chat}{controls.chatDestination}</div>
        <section>
          <h2>Needs you</h2>
          {controls.attentionStatus}
          {controls.review}
        </section>
      </div>
      <section>
        <h2>Recent changes</h2>
        {controls.recentStatus}
        {controls.changes}
      </section>
    </>
  ), root);
}

type TopicReader = NonNullable<NonNullable<Parameters<typeof mountTopicPage>[3]>['renderReader']>;

const renderTopicReader: TopicReader = (root, controls) => {
  let readerBody!: HTMLDivElement;
  const dispose = render(() => (
    <>
      {controls.breadcrumb}
      <div class="reader-document-header">
        {controls.noteTitle}{controls.noteModes}{controls.documentAction}
        {controls.suggestionMenu}{controls.backToOverview}
      </div>
      <div class="reader-body" ref={node => { readerBody = node; }}>
        {controls.content}{controls.source}
      </div>
      {controls.suggestionDialog}
    </>
  ), root);
  return { readerBody, dispose };
};

const mountTopicWorkspace: typeof mountTopicPage = (container, context, state, options) =>
  mountTopicPage(container, context, state, { ...options, renderOverview: renderTopicOverview, renderReader: renderTopicReader });

function mountSidebarShell(container: HTMLElement, slots: {
  styles: HTMLElement;
  header: HTMLElement;
  status: HTMLElement;
  projection: HTMLElement;
  native: HTMLElement;
  dialogContainer: HTMLElement;
}) {
  return render(() => (
    <>
      {slots.styles}
      <div class="topic-sidebar">{slots.header}{slots.status}{slots.projection}{slots.native}</div>
      {slots.dialogContainer}
    </>
  ), container);
}

type SidebarTopic = {
  details: HTMLElement;
  children: HTMLElement;
  notices: string[];
  chats: HTMLButtonElement[];
  chatListLabel: string;
  actions: HTMLElement;
};

function mountSidebarDirectory(container: HTMLElement, directory: {
  general?: HTMLButtonElement;
  inbox: {
    body: HTMLElement;
    disclosure: HTMLButtonElement;
    empty: string;
    entries: { name: string; chat: HTMLButtonElement; targetLabel: HTMLElement; selection: HTMLElement; assign: HTMLButtonElement }[];
  };
  categories: { body: HTMLElement; disclosure: HTMLButtonElement; entries: SidebarTopic[]; empty: string }[];
}) {
  return render(() => {
    const inbox = directory.inbox;
    inbox.body.append(inbox.empty ? <p>{inbox.empty}</p> : (
      <ul>{inbox.entries.map(entry => (
        <li>
          <strong>{entry.name}</strong><br />
          {entry.chat}<p>No Topic assigned.</p>
          {entry.targetLabel}{entry.selection}{entry.assign}
        </li>
      ))}</ul>
    ));
    return <>
      <section>{directory.general}</section>
      <section><h2>{inbox.disclosure}</h2>{inbox.body}</section>
      {directory.categories.map(category => {
        // The native controller keeps its exact action controls and disclosure
        // targets. Solid owns how the projected rows are composed around them.
        category.body.append(category.empty ? <p class="topic-empty">{category.empty}</p> : (
          <ul>{category.entries.map(entry => {
            entry.children.append(...entry.notices.map(notice => <p>{notice}</p>), ...(entry.chats.length ? [
              <ul aria-label={entry.chatListLabel}>{entry.chats.map(control => <li>{control}</li>)}</ul>
            ] : []), entry.actions);
            return <li>{entry.details}</li>;
          })}</ul>
        ));
        return <section><h2>{category.disclosure}</h2>{category.body}</section>;
      })}
    </>;
  }, container);
}

const sidebarRenderers = { mountShell: mountSidebarShell, mountDirectory: mountSidebarDirectory };

function mountFilesShell(container: HTMLElement, slots: { controls: HTMLElement; content: HTMLElement; style: string }) {
  return render(() => <section style={slots.style}>{slots.controls}{slots.content}</section>, container);
}

function mountFilesLocation(container: HTMLElement, view: { location: string; selectLocation: (value: string) => void; style: string }) {
  return render(() => (
    <select aria-label="Files location" style={view.style} onChange={event => view.selectLocation(event.currentTarget.value)}>
      <option value="topic" selected={view.location === 'topic'}>Topic files</option>
      <option value="session" selected={view.location === 'session'}>Session files</option>
    </select>
  ), container);
}

function mountFilesNotice(container: HTMLElement, view: { text: string; detail: string }) {
  return render(() => <><p role="status">{view.text}</p>{view.detail}</>, container);
}

const filesRenderers = { mountShell: mountFilesShell, mountLocation: mountFilesLocation, mountNotice: mountFilesNotice };

function mountPlannerLanes(container: HTMLElement, lanes: { key: string; heading: string; empty: string; rows: HTMLElement[] }[]) {
  return render(() => lanes.map(lane => (
    <section class="cc-planner-lane" data-board-lane={lane.key}>
      <h3>{lane.heading}</h3>
      {lane.empty && <p>{lane.empty}</p>}
      {lane.rows}
    </section>
  )), container);
}

function mountAttentionReviews(container: HTMLElement, rows: { recordId: string; label: string }[], open: (recordId: string) => void) {
  return render(() => (
    <>
      <h3>Items to review</h3>
      {rows.map(row => (
        <button type="button" data-focus-identity={'attention:' + row.recordId} onClick={() => open(row.recordId)}>{row.label}</button>
      ))}
    </>
  ), container);
}

const renderers = { mountTitle, mountActivity, mountCoverage, mountIntakeRows, mountPlannerLanes, mountAttentionReviews };
const mountPlanner: ControlUiView = (container, context) => mountPlannerPage(container, context, undefined, renderers);
const mountDashboard = (container: Parameters<ControlUiView>[0], context: Parameters<ControlUiView>[1], intakeResumes: Parameters<typeof mountAttentionPage>[5]) => mountAttentionPage(container, context, undefined, 'dashboard', renderers, intakeResumes);

export { mountTopics };
export default createNativePlugin({ mountPlanner, mountDashboard, mountHistory, mountTopicsPage, mountTopicWorkspace, sidebarRenderers, filesRenderers });
