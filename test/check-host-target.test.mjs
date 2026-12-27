import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { checkHostTarget } from '../scripts/check-host-target.mjs';

const version = '2099.1.21';
const commit = 'a'.repeat(40);
const integrity = 'sha512-' + Buffer.alloc(64, 1).toString('base64');
const target = { version, commit, integrity };

function pins() {
  const tuple = { host: { range: '=' + version, commit }, pluginApi: { package: 'openclaw', range: '=' + version } };
  const pkg = {
    commandCenter: { compatibilityTuple: structuredClone(tuple) },
    peerDependencies: { openclaw: version },
    devDependencies: { openclaw: 'file:./openclaw-current.tgz' },
    openclaw: { compat: { pluginApi: '=' + version } }
  };
  const lock = { packages: {
    '': structuredClone(pkg),
    'node_modules/openclaw': { version, integrity, resolved: 'file:openclaw-current.tgz' }
  } };
  return { pkg, lock, tuple };
}

test('an internally valid baseline does not satisfy a different release target', () => {
  assert.match(checkHostTarget(pins(), target), /2099\.1\.21/);
  for (const other of [
    { version: '2099.1.28' }, { commit: 'b'.repeat(40) },
    { integrity: 'sha512-' + Buffer.alloc(64, 2).toString('base64') }
  ]) assert.throws(() => checkHostTarget(pins(), { ...target, ...other }), /repin/i);
});

test('missing or mutable targets never default to the checked-out baseline', () => {
  for (const other of [
    { version: '' }, { version: 'latest' }, { version: '^2099.1.21' }, { commit: 'main' },
    { commit: '0'.repeat(40) }, { commit: undefined }, { integrity: undefined },
    { integrity: 'sha512-not-an-integrity' }, { integrity: integrity + '\n::notice::untrusted' }
  ]) assert.throws(() => checkHostTarget(pins(), { ...target, ...other }), /exact/i);
  assert.throws(() => checkHostTarget(pins()), /exact/i);
});

test('drift in any pin mirror or a registry substitution stops preparation', () => {
  for (const change of [
    ({ tuple }) => { tuple.host.commit = 'b'.repeat(40); },
    ({ tuple }) => { tuple.pluginApi.range = '=2099.1.14'; },
    ({ pkg }) => { pkg.commandCenter.compatibilityTuple.host.range = '=2099.1.14'; },
    ({ pkg }) => { pkg.peerDependencies.openclaw = '*'; },
    ({ pkg }) => { pkg.openclaw.compat.pluginApi = '*'; },
    ({ pkg }) => { pkg.devDependencies.openclaw = version; },
    ({ lock }) => { lock.packages[''].commandCenter.compatibilityTuple.pluginApi.package = 'another'; },
    ({ lock }) => { lock.packages[''].peerDependencies.openclaw = '2099.1.14'; },
    ({ lock }) => { lock.packages[''].devDependencies.openclaw = version; },
    ({ lock }) => { lock.packages['node_modules/openclaw'].version = '2099.1.14'; },
    ({ lock }) => { lock.packages['node_modules/openclaw'].resolved = 'https://example.invalid/stock'; },
    ({ lock }) => { lock.packages['node_modules/openclaw'].integrity = 'invalid'; }
  ]) {
    const input = pins();
    change(input);
    assert.throws(() => checkHostTarget(input, target));
  }
});

const workflow = readFileSync('.github/workflows/package-candidate.yml', 'utf8');
const changes = workflow.split('\n  changes:')[1].split('\n  host:')[0];

test('manual packaging forwards all three independent values and fails before routing', () => {
  const sdk = JSON.parse(readFileSync('package-lock.json', 'utf8')).packages['node_modules/openclaw'];
  const host = JSON.parse(readFileSync('src/compatibility-tuple.json', 'utf8')).host;
  const script = changes.split('      - name: Check the independent SDK target')[1].split('      - name:')[0];
  assert.match(script, /if: github\.event_name == 'workflow_dispatch'/);
  for (const [key, name] of [['TARGET_VERSION', 'host_version'], ['TARGET_COMMIT', 'host_commit'], ['SDK_INTEGRITY', 'sdk_integrity']]) {
    assert.match(workflow, new RegExp('      ' + name + ':\\n[^\\n]+\\n        required: true'));
    assert.ok(script.includes(key + ': ${{ inputs.' + name + ' }}'));
  }
  assert.match(changes, /node scripts\/check-host-target\.mjs[\s\S]*node scripts\/delivery-scope\.mjs/);
  const run = (overrides = {}) => spawnSync('bash', ['-c', script.split('        run: |\n')[1]], {
    encoding: 'utf8', env: { PATH: process.env.PATH, GITHUB_EVENT_NAME: 'workflow_dispatch',
      GITHUB_STEP_SUMMARY: '/dev/null', TARGET_VERSION: sdk.version, TARGET_COMMIT: host.commit,
      SDK_INTEGRITY: sdk.integrity, ...overrides }
  });
  const valid = run();
  assert.equal(valid.status, 0, valid.stderr);
  assert.match(valid.stdout, /selected SDK pins match/);
  for (const key of ['TARGET_VERSION', 'TARGET_COMMIT', 'SDK_INTEGRITY']) {
    const failed = run({ [key]: '' });
    assert.equal(failed.status, 1);
    assert.match(failed.stderr, /exact/i);
  }
  const mismatch = run({ TARGET_COMMIT: host.commit === commit ? 'b'.repeat(40) : commit });
  assert.equal(mismatch.status, 1);
  assert.match(mismatch.stderr, /repin/i);
});

test('baseline reporting supports PR heads from before this check was introduced', () => {
  const report = workflow.split("      - name: Report the actual package checkout's baseline")[1].split('      - name:')[0];
  assert.match(report, /if: github\.event_name != 'workflow_dispatch'/);
  function run(cwd) {
    const result = spawnSync('bash', ['-c', report.split('        run: |\n')[1]], {
      cwd, encoding: 'utf8', env: { PATH: process.env.PATH, GITHUB_EVENT_NAME: 'pull_request', GITHUB_STEP_SUMMARY: '/dev/null' }
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /baseline only/i);
    return result.stdout;
  }
  assert.match(run('.'), /@[0-9a-f]{40}/);
  assert.match(run('test'), /older checkout/i);
});
