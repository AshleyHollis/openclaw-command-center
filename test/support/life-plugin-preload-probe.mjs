import assert from 'node:assert/strict';

export async function probePluginShellPreloads({ createPage, topicsUrl, builtHtml, topicName }) {
  const newTemplate = /<template data-openclaw-route-preloads="new">([\s\S]*?)<\/template>/.exec(builtHtml)?.[1];
  assert.ok(newTemplate, 'No trusted New route preload template in the packaged shell');
  const names = [...newTemplate.matchAll(/<link[^>]+href="\.\/assets\/((?:control-ui-boot-shared|solid-runtime|device-signing-runtime)[\w.-]+\.(m?js|css))"[^>]*>/g)]
    .map(([, name, extension]) => ({ name, extension }));
  assert.ok(names.some(({ name }) => /^control-ui-boot-shared-/.test(name)));
  const observations = [];
  // Fresh guarded browser contexts on the same exact Gateway. Both variants
  // observe the original document and alternating order balances caches.
  for (const early of [false, true, true, false, true, false]) {
    const page = await createPage();
    try {
      await page.addInitScript(({ early, names }) => {
        const observer = new MutationObserver(() => {
          const existing = [...document.querySelectorAll('link[rel="modulepreload"]')].find(link =>
            /\/assets\/control-ui-connection-[\w.-]+\.js$/.test(new URL(link.href).pathname));
          if (!existing || !document.head) return;
          const base = new URL('.', existing.href);
          if (base.origin !== location.origin) return;
          observer.disconnect();
          const injected = [];
          if (early) for (const { name, extension } of names) {
            const url = new URL(name, base).href;
            if ([...document.querySelectorAll('link[href]')].some(link => link.href === url)) continue;
            const link = document.createElement('link');
            link.rel = extension === 'css' ? 'preload' : 'modulepreload';
            if (extension === 'css') link.as = 'style';
            link.crossOrigin = '';
            link.href = url;
            document.head.append(link);
            injected.push(name);
          }
          globalThis.__lifePluginPreloads = injected;
        });
        observer.observe(document, { childList: true, subtree: true });
      }, { early, names });
      const started = performance.now();
      try {
        await page.goto(topicsUrl.href, { waitUntil: 'domcontentloaded', timeout: 20_000 });
        await page.locator('openclaw-plugin-page').getByRole('button', { name: `View Notes for ${topicName}`, exact: true }).waitFor({ timeout: 20_000 });
      } catch (error) {
        const state = await page.evaluate(() => ({
          readyState: document.readyState,
          pluginPage: Boolean(document.querySelector('openclaw-plugin-page')),
          preloadProbe: Array.isArray(globalThis.__lifePluginPreloads)
        })).catch(() => null);
        throw new Error(`Native Topics did not become visible in the preload diagnostic (${error.name}; ${JSON.stringify(state)})`);
      }
      const elapsedMs = performance.now() - started;
      const { injected, timings } = await page.evaluate(files => ({
        injected: globalThis.__lifePluginPreloads,
        timings: performance.getEntriesByType('resource').flatMap(entry => {
          const url = new URL(entry.name);
          const name = url.pathname.split('/').at(-1);
          return url.origin === location.origin && files.includes(name)
            ? [{ name, start: entry.startTime, end: entry.responseEnd }] : [];
        })
      }), names.map(({ name }) => name));
      assert.ok(Array.isArray(injected), 'The probe must see the packaged shell in both variants');
      if (early) {
        assert.ok(injected.some(name => /^control-ui-boot-shared-(?!styles-)[\w-]+\.js$/.test(name)),
          'The experimental page must issue the shared boot preload');
      } else {
        assert.deepEqual(injected, []);
      }
      assert.ok(timings.some(({ name, start, end }) =>
        /^control-ui-boot-shared-(?!styles-)[\w-]+\.js$/.test(name) && end >= start && start > 0),
      'The browser must request the shared boot entry in both variants');
      observations.push({ early, elapsedMs, timings });
    } finally {
      await page.close();
    }
  }
  console.log(`# life-plugin-preload-probe=${JSON.stringify(observations)}`);
}
