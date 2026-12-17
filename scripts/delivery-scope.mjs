import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const both = 'host=true\napp=true\n';
const finances = 'apps/finances/';
const appFiles = new Set([
  'index.html', 'package.json', 'package-lock.json', 'vite.config.mjs',
  'tsconfig.json', 'journey.mjs', 'README.md',
]);
const shared = new Set(['scripts/delivery-scope.mjs', 'test/delivery-scope.test.mjs', 'src/compatibility-tuple.json']);
const validSha = value => typeof value === 'string' && /^(?!0{40})[0-9a-f]{40}$/.test(value);
const git = args => execFileSync('git', args, { stdio: ['ignore', 'pipe', 'ignore'] });

// Only a complete diff confined to the presentation files may skip host checks.
export function deliveryScope({ GITHUB_EVENT_NAME: event, BASE_SHA: base, HEAD_SHA: head }, run = git) {
  if (!['push', 'pull_request'].includes(event) || !validSha(base) || !validSha(head)) return both;
  // --merge-base refuses ambiguous merge bases. A move must expose both paths.
  const range = event === 'pull_request' ? ['--merge-base', base, head] : [base + '..' + head];
  let diff;
  try {
    const bytes = run(['diff', '--name-only', '-z', '--no-renames', '--no-relative',
      '--no-ext-diff', '--ignore-submodules=none', ...range, '--']);
    diff = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return both;
  }
  if (!diff.endsWith('\0')) return both;

  let host = false;
  let app = false;
  for (const path of diff.slice(0, -1).split('\0')) {
    if (path.includes('\\') || path.split('/').some(part => !part || part === '.' || part === '..')) return both;
    if (shared.has(path) || path.startsWith('.github/workflows/') || path.startsWith('apps/hosting/')) return both;
    if (path.startsWith(finances)) {
      const file = path.slice(finances.length);
      if (!file.startsWith('src/') && !appFiles.has(file)) return both;
      app = true;
    } else {
      host = true;
    }
  }
  return 'host=' + host + '\napp=' + app + '\n';
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  appendFileSync(process.env.GITHUB_OUTPUT, deliveryScope(process.env));
}
