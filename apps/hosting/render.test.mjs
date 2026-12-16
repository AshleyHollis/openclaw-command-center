import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { publish, select, serve } from '../finances/release.mjs';
import { startReader, topology } from './render.mjs';

const image = 'node:24.24.0-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8';
const files = { 'release.mjs': 'export function serve() {}', 'install.mjs': '// local writer' };

test('one isolated reader with a loopback-only checker and an independent strategic merge patch', () => {
  const rendered = topology(image, files);
  const { claim, runtime, deployment, patch } = rendered;
  assert.deepEqual(Object.keys(rendered).sort(), ['claim', 'deployment', 'patch', 'runtime']);
  for (const object of Object.values(rendered)) assert.equal(object.metadata.namespace, 'life-app-lab');
  assert.equal(claim.kind, 'PersistentVolumeClaim');
  assert.equal(claim.metadata.name, 'finances-store');
  assert.deepEqual(claim.spec.accessModes, ['ReadWriteOnce']);
  assert.equal(deployment.spec.replicas, 1);
  assert.equal(deployment.spec.strategy.type, 'Recreate');
  const template = deployment.spec.template, pod = template.spec;
  assert.deepEqual(template.metadata.labels, { ...deployment.spec.selector.matchLabels, ...patch.spec.template.metadata.labels });
  assert.equal(patch.metadata.name, 'lab-gateway');
  assert.deepEqual(Object.keys(patch.spec), ['template']);
  const addition = patch.spec.template.spec;
  assert.equal(addition.containers.length, 1);
  assert.deepEqual(Object.keys(addition).sort(), ['containers', 'volumes']);
  assert.equal(patch.spec.template.metadata.labels['finances-reader'], 'local');
  const [reader, checker] = pod.containers;
  assert.deepEqual(pod.containers.map(c => c.name), ['finances', 'portal-check']);
  assert.deepEqual(addition.containers[0], reader);
  assert.equal(reader.readinessProbe, undefined);
  assert.ok(reader.command.at(-1).includes(startReader.toString()));
  assert.match(reader.command.at(-1), /\(serve, wait, "\/store", 19484\)/);
  assert.match(checker.readinessProbe.exec.command.at(-1), /http:\/\/127\.0\.0\.1:19484\//);
  assert.equal(checker.volumeMounts, undefined);
  assert.deepEqual(addition.volumes, pod.volumes);
  assert.deepEqual(pod.volumes, [
    { name: 'finances-runtime', configMap: { name: runtime.metadata.name, defaultMode: 0o444 } },
    { name: 'finances-store', persistentVolumeClaim: { claimName: claim.metadata.name } }
  ]);
  assert.deepEqual(reader.volumeMounts, [
    { name: 'finances-runtime', mountPath: '/runtime', readOnly: true },
    { name: 'finances-store', mountPath: '/store', readOnly: true }
  ]);
  assert.equal(pod.automountServiceAccountToken, false);
  assert.equal(pod.enableServiceLinks, false);
  assert.equal(pod.securityContext.fsGroup, 1000);
  for (const spec of [pod, addition]) {
    assert.ok(!spec.hostNetwork && !spec.initContainers);
    for (const container of spec.containers) {
      assert.equal(container.image, image);
      assert.ok(!container.ports && !container.env && !container.envFrom);
      assert.deepEqual(container.securityContext, {
        runAsNonRoot: true, runAsUser: 1000, runAsGroup: 1000,
        allowPrivilegeEscalation: false, readOnlyRootFilesystem: true,
        capabilities: { drop: ['ALL'] }, seccompProfile: { type: 'RuntimeDefault' }
      });
    }
  }
});

test('immutable runtime changes only with runtime bytes, never with a selection', () => {
  const { runtime, deployment } = topology(image, files);
  assert.equal(runtime.kind, 'ConfigMap');
  assert.equal(runtime.immutable, true);
  assert.match(runtime.metadata.name, /^finances-runtime-[a-f0-9]{32}$/);
  assert.deepEqual(runtime.data, files);
  const reordered = Object.fromEntries(Object.entries(files).reverse());
  assert.deepEqual(topology(image, reordered).deployment, deployment);
  for (const key of Object.keys(files)) {
    const next = topology(image, { ...files, [key]: files[key] + '\n' });
    assert.notEqual(next.runtime.metadata.name, runtime.metadata.name);
    assert.notEqual(next.deployment.spec.template.metadata.labels['finances-runtime'],
      deployment.spec.template.metadata.labels['finances-runtime']);
    assert.deepEqual(next.deployment.spec.selector, deployment.spec.selector);
  }
});

test('rejects unpinned or substituted images and unexpected runtime input', () => {
  for (const bad of [image.split('@')[0], 'example.invalid/' + image, image.slice(1), image.slice(0, -1)]) {
    assert.throws(() => topology(bad, files), /image/);
  }
  for (const bad of [{}, { ...files, 'index.html': '<html>' }, { ...files, 'release.mjs': '' }]) {
    assert.throws(() => topology(image, bad), /release\.mjs/);
  }
});

test('reader retries an empty store and serves the first selection on loopback', async t => {
  const root = mkdtempSync(join(import.meta.dirname, '.reader-test-'));
  const dist = join(root, 'dist'), store = join(root, 'store');
  let server, retries = 0;
  t.after(async () => {
    if (server) await new Promise(resolve => server.close(resolve));
    rmSync(root, { recursive: true, force: true });
  });
  mkdirSync(store);
  mkdirSync(join(dist, 'assets'), { recursive: true });
  const html = '<script src="/assets/index-exampleA.js"></script><link rel="stylesheet" href="/assets/index-exampleA.css">';
  writeFileSync(join(dist, 'index.html'), html);
  writeFileSync(join(dist, 'assets/index-exampleA.js'), 'const layout = "A";');
  writeFileSync(join(dist, 'assets/index-exampleA.css'), 'main { color: teal }');
  // Model a writer finishing during the first retry delay, without sleeping.
  server = await startReader(serve, delay => {
    assert.equal(delay, 5000);
    assert.equal(++retries, 1);
    select(store, publish(dist, store));
  }, store, 0);
  assert.equal(retries, 1);
  assert.equal(server.address().address, '127.0.0.1');
  const response = await fetch('http://127.0.0.1:' + server.address().port + '/', { redirect: 'error' });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-cache');
  assert.equal(await response.text(), html);
});
