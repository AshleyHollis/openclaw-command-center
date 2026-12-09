/** @jsxImportSource @solidjs/web */
import { render } from '@solidjs/web';
import type { ControlUiView } from 'openclaw/plugin-sdk/control-ui';
import { mountAttentionPage, mountPlannerPage } from './attention-page.mjs';
import type { intakeCoverageView } from './intake-coverage.mjs';
import { mountHistoryPage } from './history-page.mjs';
import { createNativePlugin } from './registration.mjs';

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
  attachments: { file: HistoryFile; caption?: string }[];
  original: unknown;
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
      {message.embedText.map(text => <p>{text}</p>)}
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

const mountHistory: ControlUiView = (container, context) => mountHistoryPage(container, context, { mountHistoryCatalog, mountHistoryMessages });

const renderers = { mountTitle, mountActivity, mountCoverage };
const mountPlanner: ControlUiView = (container, context) => mountPlannerPage(container, context, undefined, renderers);
const mountDashboard = (container: Parameters<ControlUiView>[0], context: Parameters<ControlUiView>[1], intakeResumes: Map<string, unknown>) => mountAttentionPage(container, context, undefined, 'dashboard', renderers, intakeResumes);

export { mountTopics } from './registration.mjs';
export default createNativePlugin({ mountPlanner, mountDashboard, mountHistory });
