// Offline only. No Kubernetes client, environment-based target or credentials.
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { readBundle, requireId } from '../finances/install.mjs';
import { topology } from './render.mjs';

const image = 'node:24.24.0-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8';
const files = Object.fromEntries(['install.mjs', 'release.mjs'].map(name =>
  [name, readFileSync(new URL('../finances/' + name, import.meta.url), 'utf8')]));
const { runtime, claim, deployment, patch } = topology(image, files);
const list = (...items) => ({ apiVersion: 'v1', kind: 'List', items });

function sidecar(target) {
  const template = target?.spec?.template;
  const pod = template?.spec;
  const containers = [...(pod?.containers ?? []), ...(pod?.initContainers ?? [])];
  if (target?.apiVersion !== 'apps/v1' || target.kind !== 'Deployment' ||
      target.metadata?.namespace !== patch.metadata.namespace || target.metadata?.name !== patch.metadata.name ||
      target.spec?.replicas !== 1 || pod?.automountServiceAccountToken !== false ||
      pod.hostNetwork || pod.securityContext?.fsGroup !== 1000 ||
      Object.keys(patch.spec.template.metadata.labels).some(k => k in (template.metadata?.labels ?? {})) ||
      !pod.containers?.some(c => c.name === 'gateway') ||
      containers.some(c => c.name === 'finances' || c.ports?.some(p => p.containerPort === 19484)) ||
      pod.volumes?.some(v => ['finances-runtime', 'finances-store'].includes(v.name) ||
        v.persistentVolumeClaim?.claimName === claim.metadata.name)) {
    throw new Error('Incompatible isolated gateway template');
  }
  return patch;
}

// Install once. The patch is an alternative for an existing lab gateway.
// A release or rollback renders no Deployment, claim, patch or runtime update.
export function plan([command, ...args]) {
  if (command === 'setup' && !args.length) return list(claim, runtime, deployment);
  if (command === 'storage' && !args.length) return list(claim, runtime);
  if (command === 'sidecar' && args.length === 1) return sidecar(JSON.parse(readFileSync(args[0])));
  const [prior, id, path, source] = args;
  const install = command === 'install' && args.length === 4;
  if (!install && !(command === 'rollback' && args.length === 2)) throw new Error('Invalid plan');
  if (prior !== 'empty' || !install) requireId(prior);
  requireId(id);
  const namespace = runtime.metadata.namespace;
  const { volumes, containers, securityContext } = structuredClone(deployment.spec.template.spec);
  const [reader] = containers;
  const mounts = reader.volumeMounts;
  mounts.find(m => m.name === 'finances-store').readOnly = false;
  const argv = [command, '/store', prior, id];
  const resources = [];
  if (install) {
    const data = JSON.stringify(readBundle(path, source, id));
    const hash = createHash('sha256').update(data).digest('hex');
    const name = 'finances-candidate-' + hash.slice(0, 32);
    resources.push({ apiVersion: 'v1', kind: 'ConfigMap', metadata: { namespace, name },
      immutable: true, data: { 'finances.json': data } });
    volumes.push({ name: 'candidate', configMap: { name, defaultMode: 0o444 } });
    mounts.push({ name: 'candidate', mountPath: '/candidate', readOnly: true });
    argv.push('/candidate/finances.json', source);
  }
  const writer = {
    name: 'writer', image, securityContext: reader.securityContext, volumeMounts: mounts,
    command: ['node', '--input-type=module', '-e',
      'import { run } from "/runtime/install.mjs"; console.log(run(process.argv.slice(1)));', '--'],
    args: argv
  };
  // RWO permits multiple pods on one node. Follow the reader, including at first boot.
  const podAffinity = { requiredDuringSchedulingIgnoredDuringExecution: [{
    labelSelector: { matchLabels: patch.spec.template.metadata.labels }, topologyKey: 'kubernetes.io/hostname'
  }] };
  resources.push({
    apiVersion: 'batch/v1', kind: 'Job',
    metadata: { namespace, generateName: 'finances-' + command + '-' },
    spec: { backoffLimit: 0, activeDeadlineSeconds: 180, template: { spec: {
      automountServiceAccountToken: false, enableServiceLinks: false, restartPolicy: 'Never',
      securityContext, affinity: { podAffinity }, containers: [writer], volumes
    } } }
  });
  return list(...resources);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(JSON.stringify(plan(process.argv.slice(2)), null, 2));
}
