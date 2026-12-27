import { readFile } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';

function exact(pin) {
  return typeof pin?.version === 'string' && /^\d{4}\.\d+\.\d+$/.test(pin.version)
    && typeof pin.commit === 'string' && /^(?!0{40})[a-f0-9]{40}$/.test(pin.commit)
    && typeof pin.integrity === 'string' && /^sha512-[A-Za-z0-9+/]{86}==$/.test(pin.integrity)
    && Buffer.from(pin.integrity.slice(7), 'base64').toString('base64') === pin.integrity.slice(7);
}

function currentPin({ pkg, tuple, lock }) {
  const root = lock.packages?.[''];
  const sdk = lock.packages?.['node_modules/openclaw'];
  const pin = { version: sdk?.version, commit: tuple?.host?.commit, integrity: sdk?.integrity };
  const range = '=' + pin.version;
  if (!exact(pin) || sdk.resolved !== 'file:openclaw-current.tgz'
      || tuple.host.range !== range || tuple.pluginApi?.package !== 'openclaw' || tuple.pluginApi.range !== range
      || pkg.openclaw?.compat?.pluginApi !== range
      || ![pkg, root].every(item => item?.peerDependencies?.openclaw === pin.version
        && item.devDependencies?.openclaw === 'file:./openclaw-current.tgz'
        && isDeepStrictEqual(item.commandCenter?.compatibilityTuple, tuple))) {
    throw new Error('Inconsistent OpenClaw pins. Check the tuple, manifest and frozen SDK lock before packaging.');
  }
  return pin;
}

// The release selection is independent of the plugin checkout. Do not derive
// it from the lock, a branch name, the npm registry or a previous package.
export function checkHostTarget(input, target) {
  if (!exact(target)) throw new Error('An exact target version, fork commit and SHA-512 SDK integrity are required.');
  const pin = currentPin(input);
  if (pin.version !== target.version || pin.commit !== target.commit || pin.integrity !== target.integrity) {
    const reason = pin.integrity !== target.integrity ? ' SDK integrity differs.' : '';
    throw new Error(`OpenClaw target ${target.version}@${target.commit}, pinned ${pin.version}@${pin.commit}.${reason} Verify the protected SDK and repin Command Center before packaging.`);
  }
  return `OpenClaw ${pin.version}@${pin.commit}: selected SDK pins match; not release qualification.`;
}

if (import.meta.main) {
  const json = async path => JSON.parse(await readFile(new URL(path, import.meta.url), 'utf8'));
  const input = { pkg: await json('../package.json'), tuple: await json('../src/compatibility-tuple.json'),
    lock: await json('../package-lock.json') };
  const args = process.argv.slice(2);
  if (!args.length && ['push', 'pull_request'].includes(process.env.GITHUB_EVENT_NAME)) {
    const pin = currentPin(input);
    console.log(`OpenClaw ${pin.version}@${pin.commit}: repository baseline only, not an upgrade qualification.`);
  } else {
    const [version, commit, integrity] = args;
    console.log(checkHostTarget(input, args.length === 3 ? { version, commit, integrity } : null));
  }
}
