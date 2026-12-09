import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

const [output] = process.argv.slice(2);
if (!output || process.argv.length !== 3) throw new Error('Provide one new CI dependency directory.');

const packageJson = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
const lockfile = JSON.parse(await readFile(new URL('../package-lock.json', import.meta.url), 'utf8'));

// These jobs build and inspect the plugin without starting a Gateway.
// Installed-host qualification still uses the unchanged host pin.
for (const manifest of [packageJson, lockfile.packages['']]) {
  delete manifest.devDependencies.openclaw;
  delete manifest.peerDependencies.openclaw;
}

await mkdir(output);
await Promise.all([
  writeFile(path.join(output, 'package.json'), JSON.stringify(packageJson, null, 2) + '\n'),
  writeFile(path.join(output, 'package-lock.json'), JSON.stringify(lockfile, null, 2) + '\n')
]);
