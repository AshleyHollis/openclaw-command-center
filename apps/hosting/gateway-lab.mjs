// Disposable lab template, admission and first boot. No live configuration input.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { withIsolatedWorld } from '../../src/fixtures.mjs';

export const gateway = 'http://127.0.0.1:19480';
export const scopes = ['operator.read', 'operator.write'];
export const headers = { 'x-fixture-openclaw-user': 'fictional-operator', 'x-forwarded-for': '192.0.2.10' };
export const topicId = '44444444-4444-4444-8444-444444444444';
export const plugin = resolve('staged/command-center');
export const read = path => JSON.parse(readFileSync(path, 'utf8'));
const stateDir = '/state/home/.openclaw';
const configPath = stateDir + '/openclaw.json';
const manifest = '/tmp/fixture.json';

async function deployment(image) {
  assert.match(image, /^gateway-lab:[a-f0-9]{40}$/);
  const { plan } = await import('./plan.mjs');
  const { securityContext } = plan(['setup']).items[2].spec.template.spec.containers[0];
  const labels = { app: 'lab-gateway' };
  const env = {
    HOME: '/state/home', OPENCLAW_HOME: '/state/home', OPENCLAW_STATE_DIR: stateDir, OPENCLAW_CONFIG_PATH: configPath,
    OPENCLAW_NO_RESPAWN: '1', OPENCLAW_DISABLE_BONJOUR: '1', OPENCLAW_SKIP_CHANNELS: '1',
    COMMAND_CENTER_DISABLE_HOSTED_PLUGIN_CATALOG: '1', COMMAND_CENTER_FIXTURE_MANIFEST: manifest
  };
  const ready = 'for (const url of ["' + gateway + '/readyz", "http://127.0.0.1:19484/"]) ' +
    'if (!(await fetch(url, { redirect: "error" })).ok) process.exit(1);';
  const container = {
    name: 'gateway', image, imagePullPolicy: 'Never', securityContext,
    env: Object.entries(env).map(([name, value]) => ({ name, value })),
    command: ['/bin/sh', '-ec', [
      'node apps/hosting/gateway-lab.mjs setup',
      'export NODE_OPTIONS=--import=file:///proof/apps/hosting/gateway-guard.mjs',
      'cd /state/home',
      'exec node /proof/node_modules/openclaw/openclaw.mjs gateway run --bind loopback'
    ].join('\n')],
    volumeMounts: [{ name: 'state', mountPath: '/state' }, { name: 'tmp', mountPath: '/tmp' }],
    readinessProbe: { exec: { command: ['node', '--input-type=module', '-e', ready] }, timeoutSeconds: 5 }
  };
  const pod = {
    automountServiceAccountToken: false, enableServiceLinks: false, securityContext: { fsGroup: 1000 },
    containers: [container],
    volumes: [{ name: 'state', persistentVolumeClaim: { claimName: 'gateway-state' } }, { name: 'tmp', emptyDir: {} }]
  };
  return {
    apiVersion: 'apps/v1', kind: 'Deployment', metadata: { name: 'lab-gateway', namespace: 'life-app-lab' },
    spec: { replicas: 1, strategy: { type: 'Recreate' }, selector: { matchLabels: labels },
      template: { metadata: { labels }, spec: pod } }
  };
}

async function admit(source) {
  const { verifyPluginArtifact } = await import('../../src/plugin-artifact.mjs');
  const receipt = read('receipt.json');
  assert.equal(receipt.sourceCommit, source);
  await verifyPluginArtifact({
    archivePath: resolve('command-center.tgz'), expectedReceipt: receipt, destinationDirectory: plugin
  });
  const { version, commit } = read('node_modules/openclaw/dist/build-info.json');
  const tuple = read('package.json').commandCenter.compatibilityTuple;
  assert.deepEqual(tuple.host, { range: '=' + version, commit });
  assert.deepEqual(read(plugin + '/dist/compatibility-tuple.json'), tuple);
  console.log('Verified Gateway and plugin', version, commit, receipt.buildDigest, receipt.archive.sha256);
}

async function setup() {
  assert.equal(process.env.COMMAND_CENTER_FIXTURE_MANIFEST, manifest);
  assert.equal(process.env.OPENCLAW_CONFIG_PATH, configPath);
  writeFileSync(manifest, JSON.stringify({ tempRoot: '/tmp', trafficLog: '/tmp/traffic.jsonl' }), { mode: 0o600 });
  // A replacement must use the persisted operator, topic and configuration.
  if (existsSync(configPath)) return;
  for (const path of [stateDir, '/state/vault', '/state/workspace']) mkdirSync(path, { recursive: true, mode: 0o700 });
  const config = await withIsolatedWorld(world => read(world.manifest.configPath), { candidateRoot: plugin });
  config.gateway = {
    mode: 'local', bind: 'loopback', port: Number(new URL(gateway).port),
    trustedProxies: ['127.0.0.1/32'], auth: { mode: 'trusted-proxy', trustedProxy: {
      userHeader: 'x-fixture-openclaw-user', allowLoopback: true, allowUsers: [headers['x-fixture-openclaw-user']],
      deviceAutoApprove: { enabled: true, scopes }
    } },
    controlUi: { ...config.gateway.controlUi, allowedOrigins: [gateway] },
    portals: { permanent: { 'cash-lab': { port: 19484, title: 'Cash Lab', path: '/' } } }
  };
  config.discovery = { mdns: { mode: 'off' } };
  config.cron = { enabled: false };
  config.agents.defaults.skipBootstrap = true;
  config.agents.defaults.workspace = '/state/workspace';
  config.plugins.entries['command-center'].config.topics.noteRoot = '/state/vault';
  const { openCommandCenterMetadataService } = await import('../../staged/command-center/dist/metadata/service.mjs');
  const owner = openCommandCenterMetadataService({ stateDir });
  try {
    owner.createTopic({ topicId, name: 'Cash Example', paraCategory: 'area', lifecycle: 'active', revision: 3 });
  } finally { owner.close(); }
  writeFileSync(configPath, JSON.stringify(config), { flag: 'wx', mode: 0o600 });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , action, value] = process.argv;
  if (action === 'deployment') console.log(JSON.stringify(await deployment(value)));
  else if (action === 'admit') await admit(value);
  else if (action === 'setup') await setup();
  else throw new Error('Unknown lab action');
}
