import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { test } from 'node:test';
import { change, pack } from '../finances/install.mjs';
import { current, serve } from '../finances/release.mjs';
import { plan } from './plan.mjs';

const source = 'a'.repeat(40);
function fixture(t) {
  const dir = mkdtempSync(join(import.meta.dirname, '.delivery-'));
  const store = join(dir, 'store');
  mkdirSync(store);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  function build(name) {
    const dist = join(dir, name);
    mkdirSync(join(dist, 'assets'), { recursive: true });
    const html = '<link rel="stylesheet" href="/assets/index-theme.css">' +
      '<script src="/assets/index-' + name + '.js"></script>';
    writeFileSync(join(dist, 'index.html'), html);
    writeFileSync(join(dist, 'assets/index-theme.css'), 'body{color:teal}');
    writeFileSync(join(dist, 'assets/index-' + name + '.js'), '/* ' + name + ' */');
    const data = pack(dist, source);
    const path = join(dir, name + '.json');
    writeFileSync(path, data);
    return { id: JSON.parse(data).id, path, html };
  }
  return { dir, store, a: build('first'), b: build('second'), c: build('third') };
}

test('rendered writer, including the actual runtime files, promotes and rolls back without changing the reader', async t => {
  const { dir, store, a, b } = fixture(t);
  const setup = plan(['setup']);
  const [, runtime, deployment] = setup.items;
  const original = JSON.stringify(setup);
  for (const [name, text] of Object.entries(runtime.data)) writeFileSync(join(dir, name), text);
  const launch = (prior, target, rollback = false) => {
    const items = plan(rollback ? ['rollback', prior, target.id] :
      ['install', prior, target.id, target.path, source]).items;
    assert.deepEqual(items.map(i => i.kind), rollback ? ['Job'] : ['ConfigMap', 'Job']);
    const job = items.at(-1), pod = job.spec.template.spec;
    assert.equal(job.metadata.namespace, 'life-app-lab');
    assert.equal(pod.automountServiceAccountToken, false);
    assert.equal(pod.restartPolicy, 'Never');
    assert.equal(pod.volumes[0].configMap.name, runtime.metadata.name);
    const [reader] = deployment.spec.template.spec.containers;
    const [writer] = pod.containers;
    assert.equal(writer.image, reader.image);
    assert.deepEqual(writer.securityContext, reader.securityContext);
    assert.deepEqual(writer.volumeMounts.filter(v => !v.readOnly).map(v => v.name), ['finances-store']);
    const placement = pod.affinity.podAffinity.requiredDuringSchedulingIgnoredDuringExecution[0];
    assert.equal(placement.topologyKey, 'kubernetes.io/hostname');
    for (const [k,v] of Object.entries(placement.labelSelector.matchLabels)) {
      assert.equal(deployment.spec.template.metadata.labels[k], v);
    }
    const transfer = join(dir, 'finances.json');
    if (!rollback) {
      assert.equal(items[0].immutable, true);
      assert.equal(items[0].metadata.name, pod.volumes.at(-1).configMap.name);
      writeFileSync(transfer, items[0].data['finances.json']);
    }
    // Substitute local mount points only. Run the rendered program with its actual argv.
    const args = writer.command.slice(1).map(s => s.replace('/runtime/install.mjs',
      pathToFileURL(join(dir, 'install.mjs')).href));
    args.push(...writer.args.map(s => s === '/store' ? store : s === '/candidate/finances.json' ? transfer : s));
    const out = execFileSync(process.execPath, args, { cwd: dir, timeout: 10000, windowsHide: true, stdio: 'pipe' });
    assert.equal(out.toString().trim(), target.id);
    assert.equal(JSON.stringify(plan(['setup'])), original);
  };
  launch('empty', a);
  const server = await serve(store, 0);
  try {
    const read = async () => (await fetch('http://127.0.0.1:' + server.address().port)).text();
    assert.equal(await read(), a.html);
    launch(a.id, b);
    assert.equal(await read(), b.html);
    assert.throws(() => change(store, b.id, a.id, '', source), /Missing candidate/);
    assert.equal(current(store), b.id);
    assert.throws(() => launch(a.id, a));
    assert.equal(await read(), b.html);
    launch(b.id, a, true);
    assert.equal(await read(), a.html);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test('sidecar is limited to a compatible isolated gateway and never overrides its pod settings', t => {
  const { dir } = fixture(t);
  const path = join(dir, 'gateway.json');
  const base = { apiVersion: 'apps/v1', kind: 'Deployment', metadata: { namespace: 'life-app-lab', name: 'lab-gateway' },
    spec: { replicas: 1, template: { spec: { securityContext: { fsGroup: 1000 },
      containers: [{ name: 'gateway' }], automountServiceAccountToken: false } } } };
  const render = template => {
    writeFileSync(path, JSON.stringify(template));
    return plan(['sidecar', path]);
  };
  const patch = render(base);
  assert.deepEqual(Object.keys(patch.spec.template.spec).sort(), ['containers', 'volumes']);
  assert.throws(() => render({ ...base, metadata: { ...base.metadata, namespace: 'other' } }));
  for (const fields of [{ hostNetwork: true }, { automountServiceAccountToken: true },
    { volumes: [{ name: 'finances-runtime' }] }, { securityContext: {} },
    { initContainers: [{ name: 'finances' }] }, { containers: [{ name: 'gateway', ports: [{containerPort:19484}] }] }]) {
    const target = structuredClone(base);
    Object.assign(target.spec.template.spec, fields);
    assert.throws(() => render(target), /Incompatible/);
  }
});

test('rejects mismatched source, wrong approved digest, malformed and altered data before selection', t => {
  const { store, dir, a, b } = fixture(t);
  change(store, 'empty', a.id, a.path, source);
  assert.throws(() => change(store, a.id, b.id, b.path, 'b'.repeat(40)));
  assert.throws(() => change(store, a.id, a.id, b.path, source));
  const original = JSON.parse(readFileSync(b.path));
  for (const files of [
    { ...original.files, '../extra': 'YQ==' },
    { ...original.files, 'index.html': 'not base64' },
    { ...original.files, 'index.html': Buffer.from(b.html + 'changed').toString('base64') }
  ]) {
    writeFileSync(b.path, JSON.stringify({ ...original, files }));
    assert.throws(() => change(store, a.id, b.id, b.path, source));
    assert.equal(current(store), a.id);
    assert.throws(() => readFileSync(join(dir, 'extra')));
  }
  writeFileSync(b.path, 'x'.repeat(512 * 1024 + 1));
  assert.throws(() => plan(['install', a.id, b.id, b.path, source]), /size limit/);
  assert.throws(() => change(store, a.id, b.id));
  assert.equal(current(store), a.id);
});

test('two distinct writer processes with the same prior ID cannot both advance the store', async t => {
  const { store, dir, a, b, c } = fixture(t);
  change(store, 'empty', a.id, a.path, source);
  const install = item => promisify(execFile)(process.execPath, [
    join(import.meta.dirname, '../finances/install.mjs'), 'install', store, a.id, item.id, item.path, source
  ], { cwd: dir, windowsHide: true, timeout: 10000 });
  const result = await Promise.allSettled([install(b), install(c)]);
  assert.equal(result.filter(r => r.status === 'fulfilled').length, 1);
  const winner = current(store);
  assert.equal(winner, result[0].status === 'fulfilled' ? b.id : c.id);
  writeFileSync(join(store, winner, 'index.html'), 'damaged');
  assert.throws(() => current(store));
  change(store, winner, a.id);
  assert.equal(current(store), a.id);
});
