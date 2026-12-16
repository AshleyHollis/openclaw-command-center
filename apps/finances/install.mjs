// This tool belongs to the fixed hosting runtime. A candidate contains only static data.
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync, lstatSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { identify, publish, select } from './release.mjs';

const format = 'finances-static-v1';
const maxBytes = 512 * 1024;

function check(ok, reason) {
  if (!ok) throw new Error(reason);
}

export function requireId(id) {
  check(typeof id === 'string' && /^[a-f0-9]{64}$/.test(id), 'Expected a release digest');
}

function validate(bundle, source, id) {
  requireId(id);
  check(typeof source === 'string' && /^(?!0{40})[a-f0-9]{40}$/.test(source), 'Expected a source commit');
  check(bundle?.format === format && bundle.source === source && bundle.id === id &&
    Object.keys(bundle).sort().join(',') === 'files,format,id,source', 'Unexpected bundle identity');
  const paths = Object.keys(bundle.files).sort();
  check(paths.length === 3 && paths.includes('index.html') &&
    paths.some(p => /^assets\/index-[A-Za-z0-9_-]+\.js$/.test(p)) &&
    paths.some(p => /^assets\/index-[A-Za-z0-9_-]+\.css$/.test(p)), 'Unexpected static file list');
  for (const path of paths) {
    const data = bundle.files[path];
    check(typeof data === 'string' && data && Buffer.from(data, 'base64').toString('base64') === data,
      'Invalid file encoding');
  }
}

export function pack(dist, source) {
  const id = identify(dist);
  const paths = ['index.html', ...readdirSync(join(dist, 'assets')).map(n => 'assets/' + n)];
  const files = Object.fromEntries(paths.map(p => [p, readFileSync(join(dist, p)).toString('base64')]));
  const bundle = { format, source, id, files };
  validate(bundle, source, id);
  const data = JSON.stringify(bundle);
  check(Buffer.byteLength(data) <= maxBytes, 'Static bundle exceeds the lab size limit');
  return data;
}

export function readBundle(path, source, id) {
  const bytes = readFileSync(path);
  check(bytes.length <= maxBytes, 'Static bundle exceeds the lab size limit');
  const bundle = JSON.parse(bytes);
  validate(bundle, source, id);
  return bundle;
}

// One selector per store. An interrupted job leaves a visible lock for inspection.
export function change(store, prior, id, candidate, source) {
  requireId(id);
  if (prior !== 'empty') requireId(prior);
  check(lstatSync(store).isDirectory(), 'Expected a dedicated store');
  const lock = join(store, '.installing');
  mkdirSync(lock);
  try {
    const pointer = join(store, 'current');
    // An invalid active asset must not prevent rollback to a verified retained version.
    const stat = lstatSync(pointer, { throwIfNoEntry: false });
    check(!stat || stat.isFile(), 'Invalid selection file');
    const previous = stat ? readFileSync(pointer, 'utf8') : 'empty';
    if (stat) requireId(previous);
    check(previous === prior, 'Selection has changed');
    if (candidate !== undefined) {
      check(typeof candidate === 'string' && candidate.length > 0, 'Missing candidate path');
      const { files } = readBundle(candidate, source, id);
      mkdirSync(join(lock, 'assets'));
      for (const [file, data] of Object.entries(files)) {
        writeFileSync(join(lock, file), Buffer.from(data, 'base64'), { flag: 'wx' });
      }
      check(identify(lock) === id, 'Static content differs from approved digest');
      check(publish(lock, store) === id, 'Stored version differs from approved digest');
    } else {
      check(prior !== 'empty', 'No selection to revert');
    }
    return select(store, id);
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}

export function run([command, ...args]) {
  if (command === 'pack' && args.length === 3) {
    const [dist, source, path] = args;
    const data = pack(dist, source);
    writeFileSync(path, data, { flag: 'wx' });
    return JSON.parse(data).id;
  }
  if (command === 'install' && args.length === 5) return change(...args);
  if (command === 'rollback' && args.length === 3) return change(...args);
  throw new Error('Invalid delivery command');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { console.log(run(process.argv.slice(2))); }
  catch { console.error('Static delivery rejected. Verify the current selection, bundle and release ID.'); process.exitCode = 1; }
}
