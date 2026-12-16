import { createHash } from 'node:crypto';

const namespace = 'life-app-lab';
const metadata = name => ({ name, namespace });
const security = () => ({
  runAsNonRoot: true, runAsUser: 1000, runAsGroup: 1000,
  allowPrivilegeEscalation: false, readOnlyRootFilesystem: true,
  capabilities: { drop: ['ALL'] }, seccompProfile: { type: 'RuntimeDefault' }
});

// Schedule the reader before the first writer. A missing selection is normal
// during bootstrap and must not force a restart of the sibling.
export async function startReader(serve, wait, store, port) {
  for (;;) {
    try { return await serve(store, port); }
    catch { await wait(5000); }
  }
}

const reader = [
  'import { serve } from "/runtime/release.mjs";',
  'import { setTimeout as wait } from "node:timers/promises";',
  `await (${startReader})(serve, wait, "/store", 19484);`
].join('\n');

// An in-pod exec probe reaches the loopback listener without exposing a Service.
const probe = [
  'const response = await fetch("http://127.0.0.1:19484/", {',
  '  method: "HEAD", redirect: "error", signal: AbortSignal.timeout(2000)',
  '});',
  'if (response.status !== 200 || response.headers.get("cache-control") !== "no-cache") process.exit(1);'
].join('\n');

export function topology(image, runtimeFiles) {
  if (typeof image !== 'string' || !/^node:24\.24\.0-bookworm-slim@sha256:[a-f0-9]{64}$/.test(image)) {
    throw new Error('Expected the digest-pinned Node lab image');
  }
  const keys = ['release.mjs', 'install.mjs'];
  if (!runtimeFiles || Object.keys(runtimeFiles).length !== keys.length ||
      !keys.every(k => Object.hasOwn(runtimeFiles, k) && typeof runtimeFiles[k] === 'string' && runtimeFiles[k].trim())) {
    throw new Error('Expected only release.mjs and install.mjs');
  }
  const data = Object.fromEntries(keys.map(k => [k, runtimeFiles[k]]));
  const revision = createHash('sha256').update(JSON.stringify(data)).digest('hex').slice(0, 32);
  const runtime = {
    apiVersion: 'v1', kind: 'ConfigMap', metadata: metadata('finances-runtime-' + revision), immutable: true, data
  };
  const claim = {
    apiVersion: 'v1', kind: 'PersistentVolumeClaim', metadata: metadata('finances-store'),
    spec: { accessModes: ['ReadWriteOnce'], resources: { requests: { storage: '1Gi' } } }
  };
  const pod = () => ({
    automountServiceAccountToken: false, enableServiceLinks: false, securityContext: { fsGroup: 1000 },
    volumes: [
      { name: 'finances-runtime', configMap: { name: runtime.metadata.name, defaultMode: 0o444 } },
      { name: 'finances-store', persistentVolumeClaim: { claimName: claim.metadata.name } }
    ],
    containers: [{
      name: 'finances', image, securityContext: security(), command: ['node', '--input-type=module', '-e', reader],
      volumeMounts: [
        { name: 'finances-runtime', mountPath: '/runtime', readOnly: true },
        { name: 'finances-store', mountPath: '/store', readOnly: true }
      ]
    }]
  });
  const placement = { 'finances-reader': 'local', 'finances-runtime': revision };
  const labels = { 'app.kubernetes.io/name': 'finances', 'app.kubernetes.io/component': 'reader' };
  const spec = pod();
  spec.containers.push({
    name: 'portal-check', image, securityContext: security(), command: ['node', '-e', 'setInterval(() => {}, 60000)'],
    readinessProbe: { exec: { command: ['node', '--input-type=module', '-e', probe] }, timeoutSeconds: 5 }
  });
  const deployment = {
    apiVersion: 'apps/v1', kind: 'Deployment', metadata: metadata('finances'),
    spec: { replicas: 1, strategy: { type: 'Recreate' }, selector: { matchLabels: labels },
      template: { metadata: { labels: { ...labels, ...placement } }, spec } }
  };
  // Strategic merge only. Leave the fictional Gateway's own containers, selectors and probes alone.
  const { volumes, containers } = pod();
  const patch = {
    apiVersion: 'apps/v1', kind: 'Deployment', metadata: metadata('lab-gateway'),
    spec: { template: { metadata: { labels: placement }, spec: { volumes, containers } } }
  };
  return { claim, runtime, deployment, patch };
}
