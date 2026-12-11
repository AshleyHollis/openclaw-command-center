import assert from 'node:assert/strict';

const windows = [
  ['cold-topics', 'cold-start', 'cold-end'],
  ['conversation-to-chat', 'conversation-start', 'conversation-end']
];

function assetName(value, base) {
  if (!value) return '(inline)';
  try {
    const url = new URL(value, base);
    return url.origin === base && /\.(m?js|css|woff2)$/.test(url.pathname)
      ? url.pathname.split('/').at(-1)
      : '(other)';
  } catch {
    return '(other)';
  }
}

export async function profileNativeScale(page, base) {
  const origin = new URL(base).origin;
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Profiler.enable');
  await cdp.send('Profiler.setSamplingInterval', { interval: 2000 });
  await page.addInitScript(() => {
    performance.setResourceTimingBufferSize(1024);
    const longTasks = [];
    new PerformanceObserver(list => {
      for (const entry of list.getEntries()) longTasks.push([entry.startTime, entry.duration]);
    }).observe({ type: 'longtask', buffered: true });
    globalThis.__lifeScaleLongTasks = longTasks;
  });
  await cdp.send('Profiler.start');
  const clock = performance.now();
  const boundaries = new Map();
  let captured;
  async function collect() {
    const { profile } = await cdp.send('Profiler.stop');
    const stages = windows.flatMap(([, start, end]) => [boundaries.get(start), boundaries.get(end)]);
    assert.ok(stages.every((at, index) => Number.isFinite(at) && (!index || at >= stages[index - 1])));
    assert.ok(profile.samples?.length > 0 && profile.samples.length === profile.timeDeltas?.length);
    const resourceSummary = await page.evaluate(() => ({
      navigation: performance.getEntriesByType('navigation').map(entry => ({
        firstByte: entry.responseStart,
        domInteractive: entry.domInteractive,
        domContentLoaded: entry.domContentLoadedEventEnd
      })),
      longTasks: globalThis.__lifeScaleLongTasks.sort((left, right) => right[1] - left[1]).slice(0, 32),
      resources: performance.getEntriesByType('resource').flatMap(entry => {
        const url = new URL(entry.name);
        return url.origin === location.origin && /\.(m?js|css|woff2)$/.test(url.pathname)
          ? [{ asset: url.pathname.split('/').at(-1), start: entry.startTime,
            end: entry.responseEnd, transfer: entry.transferSize }]
          : [];
      })
    }));
    const nodes = new Map(profile.nodes.map(node => [node.id, node]));
    const counts = windows.map(() => new Map());
    let sampleMs = 0;
    for (const [index, nodeId] of profile.samples.entries()) {
      const duration = profile.timeDeltas[index] / 1000;
      sampleMs += duration;
      const window = windows.findIndex(([, start, end]) =>
        sampleMs >= boundaries.get(start) && sampleMs < boundaries.get(end));
      if (window === -1) continue;
      const { functionName, url } = nodes.get(nodeId).callFrame;
      const asset = assetName(url, origin);
      const label = asset === '(other)' ? asset : `${asset} ${functionName || '(anonymous)'}`;
      counts[window].set(label, (counts[window].get(label) ?? 0) + duration);
    }
    assert.ok(counts.every(group => group.size > 0));
    const cpu = Object.fromEntries(windows.map(([name], index) => [name, [...counts[index]]
      .sort((left, right) => right[1] - left[1]).slice(0, 18)
      .map(([label, duration]) => [label, Math.round(duration)])]));
    const resources = resourceSummary.resources.sort((a, b) => b.end - b.start - (a.end - a.start)).slice(0, 28);
    console.log(`# life-scale-diagnostic=${JSON.stringify({ boundaries: Object.fromEntries(boundaries),
      cpu, navigation: resourceSummary.navigation, longTasks: resourceSummary.longTasks, resources })}`);
  }
  return {
    progress(stage) {
      if (!windows.some(([, start, end]) => stage === start || stage === end)) return;
      boundaries.set(stage, performance.now() - clock);
      if (stage === 'conversation-end') captured = collect().then(() => ({}), error => ({ error }));
    },
    async finish() {
      const result = await captured;
      if (result?.error) throw result.error;
      if (!result) throw new Error('Profile did not reach the real Chat pane.');
    }
  };
}
