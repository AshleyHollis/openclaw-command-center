import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

const releaseId = /^[0-9a-f]{64}$/;
const assetName = /^(?:index-[a-zA-Z0-9_-]+\.(?:css|js)|observer-[a-zA-Z0-9_-]+\.js)$/;
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const csp = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; base-uri 'none'; form-action 'none'";
function check(ok, message = 'Invalid static release') {
  if (!ok) throw new Error(message);
}

function directory(path, create = false) {
  const root = resolve(path);
  for (let dir = root; dir !== dirname(dir); dir = dirname(dir)) {
    const stat = lstatSync(dir, { throwIfNoEntry: false });
    check(stat ? stat.isDirectory() : create, 'Expected a directory without symlinks');
  }
  if (create) mkdirSync(root, { recursive: true });
  return root;
}

function read(path) {
  check(lstatSync(path).isFile(), 'Expected a regular file');
  return readFileSync(path);
}

// Accept only the single-entry Vite build. The optional second script is a local test observer.
function inspect(root, expected) {
  check(readdirSync(root).sort().join(',') === 'assets,index.html');
  const assets = join(root, 'assets');
  check(lstatSync(assets).isDirectory());
  const names = readdirSync(assets).sort();
  check(names.every(name => assetName.test(name)));
  const files = new Map();
  for (const path of ['index.html', ...names.map(name => 'assets/' + name)]) {
    const bytes = read(join(root, path));
    check(bytes.length > 0);
    files.set(path, { bytes, hash: sha(bytes) });
  }
  const html = files.get('index.html').bytes.toString('utf8');
  const refs = [...html.matchAll(/\s(src|href)\s*=\s*(["'])([^"']+)\2/gi)].map(m => m[1] + ':' + m[3]);
  const wanted = names.map(n => (n.endsWith('.css') ? 'href:' : 'src:') + '/assets/' + n);
  const kinds = names.map(n => n.startsWith('observer-') ? 'observer' : n.split('.').pop()).sort().join(',');
  check(kinds === 'css,js' || kinds === 'css,js,observer');
  check(JSON.stringify(refs.sort()) === JSON.stringify(wanted.sort()), 'Entry and assets disagree');
  const id = sha(JSON.stringify([...files].map(([name, file]) => [name, file.hash])));
  check(expected === undefined || expected === id, 'Release integrity failure');
  return { id, files };
}

function load(store, id) {
  check(typeof id === 'string' && releaseId.test(id), 'Invalid release ID');
  const root = join(store, id);
  check(lstatSync(root).isDirectory());
  return inspect(root, id);
}

const retained = store => readdirSync(store).filter(name => releaseId.test(name));

export function identify(dist) {
  return inspect(directory(dist)).id;
}

export function publish(dist, store) {
  const { id, files } = inspect(directory(dist));
  const destination = relative(dist, store);
  check(destination === '..' || destination.startsWith('..' + sep) || isAbsolute(destination), 'Store must be outside dist');
  const root = directory(store, true);
  // A single staging directory serializes publishers. Readers see only complete, named releases.
  const staging = join(root, '.publishing');
  mkdirSync(staging);
  let moved = false;
  try {
    const releases = retained(root);
    for (const previous of releases) {
      for (const [name, file] of load(root, previous).files) {
        if (name !== 'index.html' && files.has(name)) {
          check(files.get(name).hash === file.hash, 'Immutable asset name collision');
        }
      }
    }
    if (releases.includes(id)) return id;
    mkdirSync(join(staging, 'assets'));
    for (const [path, file] of files) writeFileSync(join(staging, path), file.bytes, { flag: 'wx' });
    inspect(staging, id);
    renameSync(staging, join(root, id));
    moved = true;
    return id;
  } finally {
    if (!moved) rmSync(staging, { recursive: true, force: true });
  }
}

export function select(store, id) {
  const root = directory(store);
  load(root, id);
  const target = join(root, 'current');
  const stat = lstatSync(target, { throwIfNoEntry: false });
  check(!stat || stat.isFile(), 'Invalid selection file');
  const next = join(root, '.next-' + randomUUID());
  writeFileSync(next, id, { flag: 'wx' });
  try { renameSync(next, target); }
  finally { rmSync(next, { force: true }); }
  return id;
}

function selected(root) {
  return load(root, read(join(root, 'current')).toString('utf8'));
}

export function current(store) {
  return selected(directory(store)).id;
}

function lookup(root, name) {
  const active = selected(directory(root));
  if (active.files.has(name)) return active.files.get(name);
  // A tab may request an earlier script or stylesheet after a switch.
  for (const id of retained(root)) {
    if (id === active.id) continue;
    const file = load(root, id).files.get(name);
    if (file) return file;
  }
}

export async function serve(store, port) {
  const root = directory(store);
  selected(root);
  check(Number.isInteger(port) && port >= 0 && port <= 65535, 'Invalid port');
  const server = createServer((req, res) => {
    if (!['GET', 'HEAD'].includes(req.method)) return res.writeHead(405, { Allow: 'GET, HEAD' }).end();
    const path = req.url.split('?')[0];
    if (path !== '/' && !(path.startsWith('/assets/') && assetName.test(path.slice(8)))) {
      return res.writeHead(404).end();
    }
    try {
      const file = lookup(root, path === '/' ? 'index.html' : path.slice(1));
      if (!file) return res.writeHead(404).end();
      const etag = '"' + file.hash + '"';
      const match = req.headers['if-none-match']?.split(',').some(s => ['*', etag, 'W/' + etag].includes(s.trim()));
      const type = path === '/' ? 'text/html' : path.endsWith('.js') ? 'text/javascript' : 'text/css';
      res.writeHead(match ? 304 : 200, {
        'Content-Type': type + '; charset=utf-8', 'Content-Security-Policy': csp,
        'Cache-Control': path === '/' ? 'no-cache' : 'public, max-age=31536000, immutable',
        'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', ETag: etag,
        'Content-Length': file.bytes.length
      });
      res.end(match || req.method === 'HEAD' ? undefined : file.bytes);
    } catch {
      res.writeHead(500, { 'Cache-Control': 'no-store' }).end();
    }
  });
  await new Promise((ready, reject) => server.once('error', reject).listen(port, '127.0.0.1', ready));
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [command, ...args] = process.argv.slice(2);
  try {
    if (command === 'identify' && args.length === 1) console.log(identify(...args));
    else if (command === 'publish' && args.length === 2) console.log(publish(...args));
    else if (command === 'select' && args.length === 2) console.log(select(...args));
    else if (command === 'current' && args.length === 1) console.log(current(...args));
    else if (command === 'serve' && args.length === 2 && /^\d+$/.test(args[1])) await serve(args[0], Number(args[1]));
    else throw new Error();
  } catch {
    console.error('Static release command failed.');
    process.exitCode = 1;
  }
}
