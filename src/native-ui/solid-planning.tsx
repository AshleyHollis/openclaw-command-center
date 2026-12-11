// @jsxImportSource @solidjs/web
import { render } from '@solidjs/web';
import type { ControlUiView } from 'openclaw/plugin-sdk/control-ui';
import { mountAttentionPage, mountPlannerPage } from './attention-page.mjs';
import type { intakeCoverageView } from './intake-coverage.mjs';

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
export const mountPlanner: ControlUiView = (container, context) => mountPlannerPage(container, context, undefined, renderers);
export const mountDashboard = (container: Parameters<ControlUiView>[0], context: Parameters<ControlUiView>[1], intakeResumes: Parameters<typeof mountAttentionPage>[5]) => mountAttentionPage(container, context, undefined, 'dashboard', renderers, intakeResumes);

