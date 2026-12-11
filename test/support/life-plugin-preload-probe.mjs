import assert from 'node:assert/strict';

export async function probePluginShellPreloads({ createPage, authorizeRequest, topicsUrl, builtHtml, topicName }) {
  const newTemplate = /<template data-openclaw-route-preloads="new">([\s\S]*?)<\/template>/.exec(builtHtml)?.[1];
  assert.ok(newTemplate, 'No trusted New route preload template in the packaged shell');
  const names = [...newTemplate.matchAll(/<link[^>]+href="\.\/assets\/((?:control-ui-boot-shared|solid-runtime|device-signing-runtime)[\w.-]+\.(m?js|css))"[^>]*>/g)]
    .map(([, name, extension]) => ({ name, extension }));
  assert.ok(names.some(({ name }) => /^control-ui-boot-shared-/.test(name)));
  const observations = [];
  // Fresh browser contexts on the same exact Gateway. Control and experiment
  // both pass through response interception, and alternating order balances caches.
  for (const early of [false, true, true, false, true, false]) {
    const page = await createPage();
    let documents = 0;
    let injected = false;
    try {
      await page.route(url => url.origin === topicsUrl.origin && url.pathname === topicsUrl.pathname, async route => {
        assert.equal(route.request().isNavigationRequest(), true);
        assert.equal(route.request().method(), 'GET');
        try {
          authorizeRequest(route.request());
        } catch {
          await route.abort();
          return;
        }
        documents += 1;
        const response = await route.fetch({ maxRedirects: 0, timeout: 15_000 });
        assert.equal(response.ok(), true);
        let body = await response.text();
        if (early) {
          const assetDirectory = /href="(\/(?:[\w.-]+\/)*assets\/)control-ui-connection-[\w.-]+\.js"/.exec(body)?.[1];
          assert.ok(assetDirectory && body.includes('</head>'));
          const hints = names.map(({ name, extension }) => {
            const attrs = extension === 'css' ? 'rel="preload" as="style"' : 'rel="modulepreload"';
            const url = `${assetDirectory}${name}`;
            return body.includes(`href="${url}"`) ? '' : `<link ${attrs} crossorigin href="${url}">`;
          }).join('');
          assert.ok(hints.length);
          body = body.replace('</head>', hints + '</head>');
          injected = true;
        }
        const headers = response.headers();
        delete headers['content-encoding'];
        delete headers['content-length'];
        await route.fulfill({ response, body, headers });
      });
      const started = performance.now();
      try {
        await page.goto(topicsUrl.href, { waitUntil: 'domcontentloaded', timeout: 20_000 });
        await page.locator('openclaw-plugin-page').getByRole('button', { name: `View Notes for ${topicName}`, exact: true }).waitFor({ timeout: 20_000 });
      } catch {
        throw new Error('Native Topics did not become visible in the preload diagnostic');
      }
      const elapsedMs = performance.now() - started;
      assert.equal(documents, 1);
      assert.equal(injected, early);
      const timings = await page.evaluate(files => performance.getEntriesByType('resource').flatMap(entry => {
        const url = new URL(entry.name);
        const name = url.pathname.split('/').at(-1);
        return url.origin === location.origin && files.includes(name)
          ? [{ name, start: entry.startTime, end: entry.responseEnd }] : [];
      }), names.map(({ name }) => name));
      assert.ok(timings.some(({ name, start, end }) =>
        /^control-ui-boot-shared-(?!styles-)[\w-]+\.js$/.test(name) && end >= start && start > 0),
      'The browser must fetch the shared boot entry in both variants');
      observations.push({ early, elapsedMs, timings });
    } finally {
      await page.close();
    }
  }
  console.log(`# life-plugin-preload-probe=${JSON.stringify(observations)}`);
}
