import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';

const packageJson = JSON.parse(await readFile('package.json', 'utf8'));
if (packageJson.devDependencies.openclaw === 'file:./openclaw-current.tgz') {
  const lock = JSON.parse(await readFile('package-lock.json', 'utf8'));
  const { commit, range } = packageJson.commandCenter.compatibilityTuple.host;
  const { integrity, resolved, version } = lock.packages['node_modules/openclaw'];
  if (!/^[a-f0-9]{40}$/.test(commit) || !/^\d{4}\.\d+\.\d+$/.test(version) ||
      range !== `=${version}` || resolved !== 'file:openclaw-current.tgz' ||
      !/^sha512-[A-Za-z0-9+/]{86}==$/.test(integrity)) {
    throw new Error('The build requires an exact OpenClaw source, package and integrity pin.');
  }
  const asset = 'openclaw-current.tgz';
  let archive = await readFile(asset).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  const present = archive !== null;
  if (!present) {
    const tag = `sdk-input-${version}-${commit}`;
    const response = await fetch(`https://github.com/AshleyHollis/openclaw/releases/download/${tag}/${asset}`, {
      signal: AbortSignal.timeout(180_000)
    });
    if (!response.ok) throw new Error(`The pinned OpenClaw SDK download returned HTTP ${response.status}.`);
    archive = Buffer.from(await response.arrayBuffer());
  }
  const observed = 'sha512-' + createHash('sha512').update(archive).digest('base64');
  if (observed !== integrity) throw new Error('The downloaded OpenClaw SDK does not match the lockfile.');
  if (!present) await writeFile(asset, archive, { flag: 'wx' });
}
