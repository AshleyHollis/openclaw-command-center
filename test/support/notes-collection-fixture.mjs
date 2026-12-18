import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { waitForFixtureClose } from './fixture-process-owner.mjs';

// Only run offline maintenance while the world owns its unused loopback port.
// Doctor's update mode permits config migration but leaves services and installs alone.
async function maintenance(world, host, signal, ...args) {
  signal.throwIfAborted();
  assert.ok(world.gatewayReservation.isReserved());
  const doctor = args[0] === 'doctor';
  const child = spawn(host.runtimeExecutable ?? process.execPath, [host.wrapper, ...args], {
    cwd: world.root, windowsHide: true, detached: process.platform !== 'win32',
    stdio: ['ignore', 'pipe', 'ignore'],
    env: {
      ...world.environment, HOME: world.root, USERPROFILE: world.root,
      TMPDIR: world.tempRoot, TEMP: world.tempRoot, TMP: world.tempRoot, PATH: '',
      OPENCLAW_CONFIG_PATH: world.manifest.configPath, OPENCLAW_STATE_DIR: path.dirname(world.manifest.configPath),
      OPENCLAW_PROFILE: path.basename(world.root), OPENCLAW_NO_RESPAWN: '1',
      COMMAND_CENTER_DISABLE_HOSTED_PLUGIN_CATALOG: '1', npm_config_offline: 'true',
      NODE_OPTIONS: `--import=${new URL('../../src/isolated-child-guard.mjs', import.meta.url).href}`,
      ...(doctor ? {
        OPENCLAW_SERVICE_REPAIR_POLICY: 'external', OPENCLAW_UPDATE_IN_PROGRESS: '1',
        OPENCLAW_UPDATE_DEFER_CONFIGURED_PLUGIN_INSTALL_REPAIR: '1',
        OPENCLAW_UPDATE_PARENT_SUPPORTS_DOCTOR_CONFIG_WRITE: '1',
        OPENCLAW_UPDATE_PARENT_ALLOWS_GATEWAY_SERVICE_REPAIR: '0',
        OPENCLAW_UPDATE_PARENT_ALLOWS_GATEWAY_ACTIVATION: '0'
      } : {})
    }
  });
  const closed = waitForFixtureClose(child, { signal, timeoutMs: doctor ? 120_000 : 60_000 });
  let output = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { if (args.includes('--json')) output += chunk; });
  const result = await closed;
  assert.equal(result.code, 0, `Isolated ${args.join(' ')} failed (${result.signal ?? result.code})`);
  if (args.includes('--json')) return JSON.parse(output);
}

export async function migrateCollection(world, host, signal) {
  const configPath = world.manifest.configPath;
  const base = JSON.parse(await readFile(configPath, 'utf8'));
  const workspace = path.join(world.root, 'workspace');
  const other = path.join(world.root, 'other');
  const collection = { path: path.join(world.root, 'archive'), pattern: 'field/**/*.md' };
  const nested = path.join(collection.path, 'field', 'river');
  const files = {
    ledger: path.join(workspace, 'memory', 'ledger.md'),
    crossing: path.join(nested, 'crossing.md'),
    retired: path.join(nested, 'landing.md'),
    excluded: path.join(collection.path, 'excluded.md'),
    separate: path.join(other, 'memory', 'station.md')
  };
  const notes = {
    ledger: 'The orchard lantern uses a ruby filament.',
    crossing: 'The violet catamaran carries a silver sextant.',
    retired: 'The jade mooring is beside the reeds.',
    excluded: 'The onyx beacon marks the coral reef.',
    separate: 'The sapphire observatory tracks comets.'
  };
  for (const [key, file] of Object.entries(files)) {
    await mkdir(path.dirname(file), { recursive: true });
    const title = ['ledger', 'crossing', 'excluded'].includes(key) ? `Larkspur ${key}` : key;
    await writeFile(file, `# ${title}\n${notes[key]}\n`, { flag: 'wx' });
  }
  const search = { provider: 'none', fallback: 'none', sources: ['memory'],
    rememberAcrossConversations: false, experimental: { sessionMemory: false } };
  await writeFile(configPath, JSON.stringify({
    gateway: { ...base.gateway, mode: 'local' }, update: base.update, models: base.models,
    plugins: { allow: ['memory-core'], slots: { memory: 'memory-core' },
      entries: { 'memory-core': base.plugins.entries['memory-core'] } },
    memory: { backend: 'qmd', citations: 'on', search },
    // The first chat would create USER.md after index readiness, changing
    // the watched corpus while the cold citation check is in flight.
    agents: { ownership: 'explicit', defaults: { ...base.agents.defaults, systemAgent: { agentId: 'main' },
      skipOptionalBootstrapFiles: ['USER.md'] },
      entries: {
        main: { workspace, memory: { search: { qmd: { extraCollections: [collection] } } } },
        other: { workspace: other }
      } }
  }));
  const cli = (...args) => maintenance(world, host, signal, ...args);
  await cli('doctor', '--fix', '--non-interactive', '--no-workspace-suggestions');
  const migrated = JSON.parse(await readFile(configPath, 'utf8'));
  assert.equal(migrated.memory.backend, undefined);
  assert.equal(migrated.memory.citations, 'on');
  assert.deepEqual(migrated.memory.search, search);
  assert.deepEqual(migrated.agents.entries.main.memory.search, { extraPaths: [collection] });
  assert.equal(migrated.agents.entries.other.memory?.search?.extraPaths, undefined);
  await cli('memory', 'index', '--force');
  const rows = await cli('memory', 'status', '--json');
  for (const [agent, count, paths] of [['main', 3, [collection]], ['other', 1, []]]) {
    const status = rows.find(row => row.agentId === agent)?.status;
    assert.equal(status?.backend, 'builtin');
    assert.equal(status.provider, 'none');
    assert.equal(status.fts.available, true);
    assert.equal(status.dirty, false);
    assert.deepEqual(status.sources, ['memory']);
    assert.deepEqual(status.extraPaths ?? [], paths);
    assert.equal(status.files, count);
    assert.ok(status.chunks >= count);
  }
  // Restore the normal isolated candidate alongside the migrated memory policy.
  migrated.plugins = { ...base.plugins, allow: [...base.plugins.allow, 'memory-core'], slots: { memory: 'memory-core' } };
  await writeFile(configPath, JSON.stringify(migrated));
  return { workspace, other, files, notes, async refresh() {
    notes.crossing = 'The amber ferry carries a brass compass.';
    await writeFile(files.crossing, `# Larkspur crossing\n${notes.crossing}\n`);
    await unlink(files.retired);
    await cli('memory', 'index', '--force', '--agent', 'main');
  } };
}
