/** @jsxImportSource @solidjs/web */
import { render } from '@solidjs/web';
import type { ControlUiView } from 'openclaw/plugin-sdk/control-ui';
import { mountPlannerPage } from './attention-page.mjs';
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

const mountPlanner: ControlUiView = (container, context) => mountPlannerPage(container, context, undefined, mountTitle);

export { mountTopics } from './registration.mjs';
export default createNativePlugin({ mountPlanner });
