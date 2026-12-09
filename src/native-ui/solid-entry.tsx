/** @jsxImportSource @solidjs/web */
import { render } from '@solidjs/web';
import type { ControlUiView } from 'openclaw/plugin-sdk/control-ui';
import { mountAttentionPage, mountPlannerPage } from './attention-page.mjs';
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

const renderers = { mountTitle, mountActivity };
const mountPlanner: ControlUiView = (container, context) => mountPlannerPage(container, context, undefined, renderers);
const mountDashboard = (container: Parameters<ControlUiView>[0], context: Parameters<ControlUiView>[1], intakeResumes: Map<string, unknown>) => mountAttentionPage(container, context, undefined, 'dashboard', renderers, intakeResumes);

export { mountTopics } from './registration.mjs';
export default createNativePlugin({ mountPlanner, mountDashboard });
