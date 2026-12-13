import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { chmod, copyFile, cp, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import canonical from '../src/compatibility-tuple.json' with { type: 'json' };
import historicalRelease from './fixtures/recovery-release-2026-9-5.json' with { type: 'json' };
import installedRelease from './fixtures/recovery-release-2026-9-7.json' with { type: 'json' };
import deployedRelease from './fixtures/recovery-release-2026-9-8.json' with { type: 'json' };
import predecessorRelease from './fixtures/recovery-release-2026-12-8.json' with { type: 'json' };
import { openCommandCenterMetadataService } from '../src/metadata/service.mjs';
import { metadataSchemaV1Sql, metadataSchemaV2Sql, metadataSchemaV3Sql, metadataSchemaV4Sql, metadataSchemaV5Sql, metadataSchemaV6Sql, metadataSchemaV7Sql, metadataSchemaV8Sql } from '../src/metadata/schema.mjs';
import { resolveCommandCenterDatabasePath, resolveCommandCenterRecoveryMigrationPath } from '../src/metadata/path.mjs';
import { MIGRATION_DIGEST, V1_TO_V2_MIGRATION_DIGEST, V1_TO_V2_MIGRATION_ID, V2_TO_V3_MIGRATION_DIGEST, V2_TO_V3_MIGRATION_ID, V3_TO_V4_MIGRATION_DIGEST, V3_TO_V4_MIGRATION_ID, V4_TO_V5_MIGRATION_DIGEST, V4_TO_V5_MIGRATION_ID, V5_TO_V6_MIGRATION_ID, V6_TO_V7_MIGRATION_DIGEST, V6_TO_V7_MIGRATION_ID, V7_TO_V8_MIGRATION_DIGEST, V7_TO_V8_MIGRATION_ID, V8_TO_V9_MIGRATION_DIGEST, V8_TO_V9_MIGRATION_ID, applyV1ToV2Migration, applyV2ToV3Migration, applyV5ToV6Migration, validateMigrationLedger } from '../src/metadata/migration-ledger.mjs';
import { ensureRecoverySnapshot, expectedRollbackRelease, verifyRollbackMaterial } from '../src/metadata/recovery.mjs';

const historicalHostCommits = [historicalRelease.host.commit, '8e58ed3d14ac21b9046bf19c96c7eb86d858cdee'];
const lastInstalledRelease = {
  ...predecessorRelease,
  host: { ...predecessorRelease.host, commit: '899f902f72a848b853296942cd528bdd01c34fdf' }
};
const committedReleases = [historicalRelease, installedRelease, deployedRelease, predecessorRelease, lastInstalledRelease];
function historicalReleaseForSchema(schemaVersion, commit, release = historicalRelease) {
  return { ...release, host: { ...release.host, commit }, commandCenterSchema: { readable: { min: 1, max: schemaVersion }, migratable: { min: 1, max: schemaVersion - 1 }, writable: { min: schemaVersion, max: schemaVersion } } };
}
function retainHistoricalRelease(manifest, commit, targetSchema = 9, release = historicalRelease) {
  if (manifest.snapshot.schemaVersion >= 6) manifest.sourceRelease = historicalReleaseForSchema(manifest.snapshot.schemaVersion, commit, release);
  manifest.targetRelease = historicalReleaseForSchema(targetSchema, commit, release);
}

const openServices = new Set();
const migrationTestHooks = Symbol.for('openclaw.command-center.test.migration-hooks');
const availableCapabilities = Object.freeze({ notes: true, sessions: true, scheduler: true, activity: true, analysis: true, attention: true, search: true });
function open(options) {
  const service = openCommandCenterMetadataService({ ...options, capabilities: options.capabilities ?? availableCapabilities });
  openServices.add(service);
  return service;
}

const migratableSchemas = [metadataSchemaV1Sql, metadataSchemaV2Sql, metadataSchemaV3Sql, metadataSchemaV4Sql, metadataSchemaV5Sql, metadataSchemaV6Sql, metadataSchemaV7Sql, metadataSchemaV8Sql];
async function seedMigratableSchema(stateDir, schemaVersion, topicId = 'topic-rollback') {
  const databasePath = resolveCommandCenterDatabasePath(stateDir);
  await mkdir(path.dirname(databasePath), { recursive: true });
  const database = new DatabaseSync(databasePath);
  try {
    database.exec(migratableSchemas[schemaVersion - 1]);
    database.prepare('INSERT INTO topics (topic_id, para_category, lifecycle, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run(topicId, 'area', 'active', 'fictional-created', 'fictional-created');
  } finally { database.close(); }
  return databasePath;
}

for (const [schemaVersion, snapshotSchema] of [3, 4, 5, 6, 7, 8].flatMap((version) => [[version, version], [version, version - 1]])) test(`schema-${schemaVersion} cannot adopt another store's prepared schema-${snapshotSchema} recovery snapshot`, async () => {
  await withState(async (sourceStateDir) => {
    const sourcePath = await seedMigratableSchema(sourceStateDir, snapshotSchema, 'topic-other-store');
    const material = ensureRecoverySnapshot({ stateDir: sourceStateDir, databasePath: sourcePath, sourceSchemaVersion: snapshotSchema });
    assert.equal(material.manifest.state, 'prepared');
    await withState(async (stateDir) => {
      const databasePath = await seedMigratableSchema(stateDir, schemaVersion);
      const recoveryDirectory = resolveCommandCenterRecoveryMigrationPath(stateDir);
      await cp(material.directory, recoveryDirectory, { recursive: true });
      const manifestPath = path.join(recoveryDirectory, 'manifest.json');
      const snapshotPath = path.join(recoveryDirectory, 'metadata.sqlite.snapshot');
      const beforeDatabase = await readFile(databasePath);
      const beforeManifest = await readFile(manifestPath);
      const beforeSnapshot = await readFile(snapshotPath);
      const service = open({ stateDir });
      const status = service.getOperatingStatus();
      assert.equal(status.mode, 'recovery-only', JSON.stringify(status));
      assert.equal(status.diagnostics[0].code, 'recovery-snapshot-mismatch');
      service.close();
      assert.deepEqual(await readFile(databasePath), beforeDatabase);
      assert.deepEqual(await readFile(manifestPath), beforeManifest);
      assert.deepEqual(await readFile(snapshotPath), beforeSnapshot);
    });
  });
});

for (const schemaVersion of [1, 2, 3, 4, 5, 6, 7, 8]) {
  test(`restored committed schema-${schemaVersion} snapshot stays Recovery-only without auto-migration`, async () => {
    await withState(async (stateDir) => {
      const databasePath = await seedMigratableSchema(stateDir, schemaVersion);
      const migrated = open({ stateDir });
      assert.equal(migrated.getOperatingStatus().mode, 'ready', JSON.stringify(migrated.getOperatingStatus()));
      const recoveryDirectory = resolveCommandCenterRecoveryMigrationPath(stateDir);
      const manifestPath = path.join(recoveryDirectory, 'manifest.json');
      const snapshotPath = path.join(recoveryDirectory, 'metadata.sqlite.snapshot');
      const manifestBytes = await readFile(manifestPath);
      const manifest = JSON.parse(manifestBytes);
      assert.equal(manifest.state, 'committed');
      assert.equal(migrated.verifyRollbackSnapshot({ snapshotId: manifest.snapshotId, priorRelease: expectedRollbackRelease(stateDir) }).sourceSchema, schemaVersion);
      migrated.close();
      await copyFile(snapshotPath, databasePath);
      await chmod(databasePath, 0o600);
      const restoredBytes = await readFile(databasePath);
      const recoveryFiles = await readdir(recoveryDirectory);

      for (let restart = 0; restart < 2; restart += 1) {
        const restored = open({ stateDir });
        const status = restored.getOperatingStatus();
        assert.equal(status.mode, 'recovery-only', JSON.stringify(status));
        assert.equal(status.schemaVersion, schemaVersion);
        assert.equal(status.diagnostics[0].code, 'rollback-snapshot-detected');
        assert.throws(() => restored.createTopic({ topicId: 'blocked', paraCategory: 'area', lifecycle: 'active' }), (error) => error.code === 'recovery-only');
        restored.close();
        assert.deepEqual(await readFile(databasePath), restoredBytes);
        assert.deepEqual(await readFile(snapshotPath), restoredBytes);
        assert.deepEqual(await readFile(manifestPath), manifestBytes);
        assert.deepEqual(await readdir(recoveryDirectory), recoveryFiles);
      }
    });
  });
}

test('schema-5 to schema-9 preserves Session locators and quarantines unproven legacy Note Folders', async () => {
  await withState(async (stateDir) => {
    const databasePath = resolveCommandCenterDatabasePath(stateDir);
    await mkdir(path.dirname(databasePath), { recursive: true });
    const database = new DatabaseSync(databasePath);
    database.exec(metadataSchemaV5Sql);
    const now = '2026-08-27T00:00:00.000Z';
    database.prepare('INSERT INTO topics (topic_id, para_category, lifecycle, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run('topic-schema-five', 'project', 'active', now, now);
    database.prepare('INSERT INTO source_references (reference_id, topic_id, source_system, source_kind, external_source_id, last_observed_revision, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run('session:schema-five', 'topic-schema-five', 'openclaw', 'session', 'agent:main:fictional-schema-five', 'session-revision-five', now, now);
    database.prepare('INSERT INTO source_references (reference_id, topic_id, source_system, source_kind, external_source_id, last_observed_revision, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run('folder:schema-five', 'topic-schema-five', 'obsidian', 'note_folder', '/fictional/legacy-folder', 'unproven-revision', now, now);
    database.prepare('INSERT INTO session_state (reference_id, session_id, status, is_primary, updated_at) VALUES (?, ?, ?, 1, ?)').run('session:schema-five', 'session-id-schema-five', 'open', now);
    database.prepare('INSERT INTO projection_bookkeeping (projection_id, source_revision, input_digest, updated_at) VALUES (?, ?, ?, ?)').run('topic-search-notes', 'source-revision-five', `sha256:${'a'.repeat(64)}`, now);
    database.close();

    const service = open({ stateDir });
    assert.deepEqual(service.getOperatingStatus(), { mode: 'ready', schemaVersion: 9, diagnostics: [], unavailableCapabilities: [] });
    assert.equal(service.getTopic('topic-schema-five').topicId, 'topic-schema-five');
    assert.equal(service.getSessionState('session:schema-five').sessionId, 'session-id-schema-five');
    assert.equal(service.getSourceLocator('session:schema-five').locator, 'agent:main:fictional-schema-five');
    assert.equal(service.listSourceRecovery('topic-schema-five')[0].referenceId, 'folder:schema-five');
    assert.equal(service.listSourceRecovery('topic-schema-five')[0].state, 'required');
    assert.equal(service.getProjectionBookkeeping('topic-search-notes').sourceRevision, 'source-revision-five');
    service.close();
    const reopened = open({ stateDir });
    assert.equal(reopened.listSourceRecovery('topic-schema-five')[0].revision, 1);
    reopened.close();
  });
});

for (const schemaVersion of [1, 2, 3, 4, 5, 6, 7, 8]) test(`a committed schema-${schemaVersion} migration manifest remains valid after a compatible host-only upgrade`, async () => {
  for (const release of committedReleases) for (const historicalCommit of release === historicalRelease ? historicalHostCommits : [release.host.commit]) await withState(async (stateDir) => {
    await seedMigratableSchema(stateDir, schemaVersion, `topic-compatible-host-upgrade-${schemaVersion}`);
    const migrated = open({ stateDir });
    assert.equal(migrated.getOperatingStatus().mode, 'ready');
    migrated.close();

    const recoveryDirectory = resolveCommandCenterRecoveryMigrationPath(stateDir);
    const manifestPath = path.join(recoveryDirectory, 'manifest.json');
    const snapshotPath = path.join(recoveryDirectory, 'metadata.sqlite.snapshot');
    const snapshotBytes = await readFile(snapshotPath);
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    retainHistoricalRelease(manifest, historicalCommit, 9, release);
    const historicalBytes = Buffer.from(JSON.stringify(manifest, null, 2) + '\n');
    await writeFile(manifestPath, historicalBytes);

    const reopened = open({ stateDir });
    assert.deepEqual(reopened.getOperatingStatus(), { mode: 'ready', schemaVersion: 9, diagnostics: [], unavailableCapabilities: [] });
    assert.equal(reopened.getTopic(`topic-compatible-host-upgrade-${schemaVersion}`).paraCategory, 'area');
    assert.equal(reopened.verifyRollbackSnapshot({ snapshotId: manifest.snapshotId, priorRelease: manifest.sourceRelease }).verified, true);
    reopened.close();
    assert.deepEqual(await readFile(manifestPath), historicalBytes, 'startup must preserve the exact historical recovery facts');
    assert.deepEqual(await readFile(snapshotPath), snapshotBytes);
  });
});

test('retained schema-6 through schema-8 target families remain readable', async () => {
  for (const release of committedReleases) for (const targetSchema of [6, 7, 8]) for (const commit of release === historicalRelease ? historicalHostCommits : [release.host.commit]) await withState(async (stateDir) => {
    // Schema-5 snapshots declare the current 5→9 recovery contract. Use the
    // retained 4→5 snapshot for a historical schema-6 target, not a 5→9 forgery.
    await seedMigratableSchema(stateDir, targetSchema === 6 ? 4 : targetSchema - 1);
    const migrated = open({ stateDir });
    assert.equal(migrated.getOperatingStatus().mode, 'ready');
    migrated.close();
    const recoveryDirectory = resolveCommandCenterRecoveryMigrationPath(stateDir);
    const manifestPath = path.join(recoveryDirectory, 'manifest.json');
    const snapshotPath = path.join(recoveryDirectory, 'metadata.sqlite.snapshot');
    const snapshotBytes = await readFile(snapshotPath);
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    retainHistoricalRelease(manifest, commit, targetSchema, release);
    const bytes = Buffer.from(JSON.stringify(manifest, null, 2) + '\n');
    await writeFile(manifestPath, bytes);
    const reopened = open({ stateDir });
    assert.equal(reopened.getOperatingStatus().mode, 'ready', JSON.stringify(reopened.getOperatingStatus()));
    assert.equal(reopened.verifyRollbackSnapshot({ snapshotId: manifest.snapshotId, priorRelease: manifest.sourceRelease }).verified, true);
    reopened.close();
    assert.deepEqual(await readFile(manifestPath), bytes);
    assert.deepEqual(await readFile(snapshotPath), snapshotBytes);
  });
});

test('historical release acceptance rejects prepared, mixed and tampered families without writes', async () => {
  const cases = [
    (manifest) => { manifest.state = 'prepared'; },
    (manifest) => { manifest.sourceRelease.host.commit = historicalHostCommits[1]; },
    (manifest) => { manifest.targetRelease.host.range = '=2026.9.7'; },
    (manifest) => { manifest.sourceRelease.host.commit = manifest.targetRelease.host.commit = '0'.repeat(40); },
    (manifest) => { manifest.targetRelease.pluginApi.range = '=2026.9.7'; },
    (manifest) => { manifest.sourceRelease.pluginApi.range = '=2026.9.7'; },
    (manifest) => { manifest.targetRelease.package.build = 'unqualified'; },
    (manifest) => {
      retainHistoricalRelease(manifest, predecessorRelease.host.commit, 9, predecessorRelease);
      manifest.state = 'prepared';
    },
    (manifest) => {
      retainHistoricalRelease(manifest, predecessorRelease.host.commit, 9, predecessorRelease);
      manifest.targetRelease.host.commit = canonical.host.commit;
    },
    (manifest) => {
      retainHistoricalRelease(manifest, lastInstalledRelease.host.commit, 9, lastInstalledRelease);
      manifest.state = 'prepared';
    },
    (manifest) => {
      retainHistoricalRelease(manifest, lastInstalledRelease.host.commit, 9, lastInstalledRelease);
      manifest.targetRelease.host.commit = predecessorRelease.host.commit;
    },
    ...[6, 7, 8].map((schemaVersion) => (manifest) => { manifest.targetRelease = historicalReleaseForSchema(schemaVersion, historicalHostCommits[0]); }),
    (manifest) => { manifest.sourceRelease.commandCenterSchema.readable.max = 9; },
    (manifest) => { manifest.targetRelease.capabilityBridgeProtocol.max = 2; }
  ];
  for (const mutate of cases) await withState(async (stateDir) => {
    const databasePath = await seedMigratableSchema(stateDir, 8);
    const migrated = open({ stateDir });
    assert.equal(migrated.getOperatingStatus().mode, 'ready');
    migrated.close();
    const directory = resolveCommandCenterRecoveryMigrationPath(stateDir);
    const manifestPath = path.join(directory, 'manifest.json');
    const snapshotPath = path.join(directory, 'metadata.sqlite.snapshot');
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    retainHistoricalRelease(manifest, historicalHostCommits[0]);
    mutate(manifest);
    const manifestBytes = Buffer.from(JSON.stringify(manifest, null, 2) + '\n');
    await writeFile(manifestPath, manifestBytes);
    const databaseBytes = await readFile(databasePath);
    const snapshotBytes = await readFile(snapshotPath);
    const refused = open({ stateDir });
    assert.equal(refused.getOperatingStatus().mode, 'recovery-only');
    assert.equal(refused.getOperatingStatus().diagnostics[0].code, 'recovery-manifest-invalid');
    refused.close();
    assert.deepEqual(await readFile(databasePath), databaseBytes);
    assert.deepEqual(await readFile(snapshotPath), snapshotBytes);
    assert.deepEqual(await readFile(manifestPath), manifestBytes);
  });
});

for (const release of [installedRelease, deployedRelease]) test(`retained ${release.host.range} recovery rejects prepared, mixed, tampered and unknown families without writes`, async () => {
  // This pairing test runs after the candidate host pin moves beyond both installed 9.7 and deployed 9.8.
  assert.notEqual(canonical.host.commit, release.host.commit);
  const cases = [
    (manifest) => { manifest.state = 'prepared'; },
    (manifest) => { manifest.sourceRelease = historicalReleaseForSchema(8, historicalHostCommits[0]); },
    (manifest) => { manifest.targetRelease.host.commit = '0'.repeat(40); },
    (manifest) => { manifest.targetRelease.pluginApi.range = '=2026.9.9'; },
    (manifest) => { manifest.sourceRelease.commandCenterSchema.readable.max = 9; },
    (manifest) => { manifest.targetRelease.package.build = 'unqualified'; },
    (manifest) => { manifest.targetRelease.capabilityBridgeProtocol.max = 2; }
  ];
  for (const mutate of cases) await withState(async (stateDir) => {
    const databasePath = await seedMigratableSchema(stateDir, 8, 'fictional-retained-release');
    const migrated = open({ stateDir });
    assert.equal(migrated.getOperatingStatus().mode, 'ready');
    migrated.close();
    const directory = resolveCommandCenterRecoveryMigrationPath(stateDir);
    const manifestPath = path.join(directory, 'manifest.json');
    const snapshotPath = path.join(directory, 'metadata.sqlite.snapshot');
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    retainHistoricalRelease(manifest, release.host.commit, 9, release);
    mutate(manifest);
    const manifestBytes = Buffer.from(JSON.stringify(manifest, null, 2) + '\n');
    await writeFile(manifestPath, manifestBytes);
    const databaseBytes = await readFile(databasePath);
    const snapshotBytes = await readFile(snapshotPath);
    const refused = open({ stateDir });
    assert.equal(refused.getOperatingStatus().mode, 'recovery-only');
    assert.equal(refused.getOperatingStatus().diagnostics[0].code, 'recovery-manifest-invalid');
    refused.close();
    assert.deepEqual(await readFile(databasePath), databaseBytes);
    assert.deepEqual(await readFile(snapshotPath), snapshotBytes);
    assert.deepEqual(await readFile(manifestPath), manifestBytes);
  });
});

test('a prepared or internally inconsistent manifest cannot cross a host commit', async () => {
  for (const mutate of [
    (manifest) => { manifest.sourceRelease.host.commit = manifest.targetRelease.host.commit = '8e58ed3d14ac21b9046bf19c96c7eb86d858cdee'; manifest.state = 'prepared'; },
    (manifest) => { manifest.sourceRelease.host.commit = '8e58ed3d14ac21b9046bf19c96c7eb86d858cdee'; },
    (manifest) => { manifest.targetRelease.host.commit = '8e58ed3d14ac21b9046bf19c96c7eb86d858cdee'; },
    (manifest) => { manifest.sourceRelease.host.commit = manifest.targetRelease.host.commit = '0'.repeat(40); },
    (manifest) => { manifest.targetRelease = { ...canonical.priorRelease, host: { ...canonical.priorRelease.host, commit: '8e58ed3d14ac21b9046bf19c96c7eb86d858cdee' } }; }
  ]) await withState(async (stateDir) => {
    await seedMigratableSchema(stateDir, 8, 'topic-refused-host-upgrade');
    const migrated = open({ stateDir });
    assert.equal(migrated.getOperatingStatus().mode, 'ready');
    migrated.close();

    const manifestPath = path.join(resolveCommandCenterRecoveryMigrationPath(stateDir), 'manifest.json');
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    mutate(manifest);
    await writeFile(manifestPath, JSON.stringify(manifest, null, 2) + '\n');

    const refused = open({ stateDir });
    assert.equal(refused.getOperatingStatus().mode, 'recovery-only');
    assert.equal(refused.getOperatingStatus().diagnostics[0].code, 'recovery-manifest-invalid');
    refused.close();
  });
});

test('schema-6 ledger accepts the authenticated schema-5 release build', async () => {
  await withState(async (stateDir) => {
    const databasePath = resolveCommandCenterDatabasePath(stateDir);
    await mkdir(path.dirname(databasePath), { recursive: true });
    const database = new DatabaseSync(databasePath);
    database.exec(metadataSchemaV5Sql);
    const snapshotId = `sha256:${'b'.repeat(64)}`;
    database.prepare('INSERT INTO schema_migrations (sequence, migration_id, migration_digest, from_version, to_version, snapshot_id, applied_build, applied_at) VALUES (1, ?, ?, 4, 5, ?, ?, ?)').run(V4_TO_V5_MIGRATION_ID, V4_TO_V5_MIGRATION_DIGEST, snapshotId, '0.3.0', '2026-08-27T00:00:00.000Z');
    applyV5ToV6Migration(database, { snapshotId, appliedAt: '2026-08-27T00:00:01.000Z' });
    assert.equal(validateMigrationLedger(database, { snapshotId }).valid, true);
    database.close();
  });
});

async function withState(run) {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'command-center-migrations-'));
  try { return await run(stateDir); } finally {
    for (const service of openServices) service.close();
    openServices.clear();
    await rm(stateDir, { recursive: true, force: true });
  }
}

async function seedV1(stateDir) {
  const databasePath = resolveCommandCenterDatabasePath(stateDir);
  await mkdir(path.dirname(databasePath), { recursive: true });
  const database = new DatabaseSync(databasePath);
  try {
    database.exec(metadataSchemaV1Sql);
    database.prepare('INSERT INTO topics (topic_id, para_category, lifecycle, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run('topic-migration', 'area', 'active', 'fictional-created', 'fictional-created');
    database.prepare('INSERT INTO policy_versions (policy_id, version, digest, updated_at) VALUES (?, ?, ?, ?)').run('policy-migration', 'v1', 'fictional-digest', 'fictional-updated');
  } finally { database.close(); }
  return databasePath;
}

async function seedV2(stateDir) {
  const databasePath = resolveCommandCenterDatabasePath(stateDir);
  await mkdir(path.dirname(databasePath), { recursive: true });
  const database = new DatabaseSync(databasePath);
  try { database.exec(metadataSchemaV2Sql); } finally { database.close(); }
  return databasePath;
}

async function seedBaselineMigratedV2(stateDir) {
  const databasePath = await seedV1(stateDir);
  const material = ensureRecoverySnapshot({ stateDir, databasePath });
  const manifest = JSON.parse(await readFile(material.manifestPath, 'utf8'));
  manifest.targetRelease.package = { name: 'openclaw-command-center', version: '0.2.0', build: '0.2.0' };
  manifest.targetRelease.host = canonical.priorRelease.host;
  manifest.targetRelease.pluginApi = canonical.priorRelease.pluginApi;
  manifest.targetRelease.commandCenterSchema = { readable: { min: 1, max: 2 }, migratable: { min: 1, max: 1 }, writable: { min: 2, max: 2 } };
  manifest.targetRelease.capabilityBridgeProtocol = canonical.priorRelease.capabilityBridgeProtocol;
  await writeFile(material.manifestPath, JSON.stringify(manifest, null, 2) + '\n');
  const database = new DatabaseSync(databasePath);
  try { applyV1ToV2Migration(database, { snapshotId: material.manifest.snapshotId }); } finally { database.close(); }
  return databasePath;
}

async function seedPublishedSchemaV3(stateDir) {
  const databasePath = await seedV1(stateDir);
  const material = ensureRecoverySnapshot({ stateDir, databasePath });
  const manifest = JSON.parse(await readFile(material.manifestPath, 'utf8'));
  manifest.targetRelease = canonical.priorRelease;
  manifest.state = 'committed';
  await writeFile(material.manifestPath, JSON.stringify(manifest, null, 2) + '\n');
  const database = new DatabaseSync(databasePath);
  try {
    applyV1ToV2Migration(database, { snapshotId: material.manifest.snapshotId });
    applyV2ToV3Migration(database, { snapshotId: material.manifest.snapshotId });
    database.prepare('UPDATE schema_migrations SET applied_build = ?').run('0.2.0');
  } finally { database.close(); }
  return databasePath;
}

test('published schema-3 recovery material and historical ledger migrate to schema 9', async () => {
  await withState(async (stateDir) => {
    const databasePath = await seedPublishedSchemaV3(stateDir);
    const service = open({ stateDir });
    assert.equal(service.getOperatingStatus().mode, 'ready', JSON.stringify(service.getOperatingStatus()));
    service.close();
    const database = new DatabaseSync(databasePath, { readOnly: true });
    try {
      assert.deepEqual(database.prepare('SELECT from_version, to_version, applied_build FROM schema_migrations ORDER BY sequence').all().map((row) => ({ ...row })), [
        { from_version: 1, to_version: 2, applied_build: '0.2.0' },
        { from_version: 2, to_version: 3, applied_build: '0.2.0' },
        { from_version: 3, to_version: 4, applied_build: '0.4.0' },
        { from_version: 4, to_version: 5, applied_build: '0.4.0' },
        { from_version: 5, to_version: 6, applied_build: '0.4.0' },
        { from_version: 6, to_version: 7, applied_build: '0.4.0' },
        { from_version: 7, to_version: 8, applied_build: '0.4.0' },
        { from_version: 8, to_version: 9, applied_build: '0.4.0' }
      ]);
    } finally { database.close(); }
  });
});

test('schema-9 validation rejects a ledger missing its trailing migration row', async () => {
  await withState(async (stateDir) => {
    const databasePath = await seedV1(stateDir);
    const initial = open({ stateDir });
    assert.equal(initial.getOperatingStatus().mode, 'ready');
    initial.close();
    const database = new DatabaseSync(databasePath);
    try { database.prepare('DELETE FROM schema_migrations WHERE to_version = 9').run(); } finally { database.close(); }
    const reopened = open({ stateDir });
    assert.equal(reopened.getOperatingStatus().mode, 'recovery-only');
    assert.equal(reopened.getOperatingStatus().diagnostics[0].code, 'migration-ledger-invalid');
  });
});

test('schema-2 stores retain and reuse baseline schema-1 recovery evidence during ordered upgrade', async () => {
  await withState(async (stateDir) => {
    const databasePath = await seedBaselineMigratedV2(stateDir);
    const service = open({ stateDir });
    assert.equal(service.getOperatingStatus().mode, 'ready', JSON.stringify(service.getOperatingStatus()));
    service.close();
    const database = new DatabaseSync(databasePath, { readOnly: true });
    try { assert.deepEqual(database.prepare('SELECT sequence, from_version, to_version FROM schema_migrations ORDER BY sequence').all().map((row) => ({ ...row })), [{ sequence: 1, from_version: 1, to_version: 2 }, { sequence: 2, from_version: 2, to_version: 3 }, { sequence: 3, from_version: 3, to_version: 4 }, { sequence: 4, from_version: 4, to_version: 5 }, { sequence: 5, from_version: 5, to_version: 6 }, { sequence: 6, from_version: 6, to_version: 7 }, { sequence: 7, from_version: 7, to_version: 8 }, { sequence: 8, from_version: 8, to_version: 9 }]); } finally { database.close(); }
  });
});

test('direct schema-2 to schema-9 migration retains a verified snapshot and contiguous ledger rows', async () => {
  await withState(async (stateDir) => {
    const databasePath = await seedV2(stateDir);
    const service = open({ stateDir });
    assert.equal(service.getOperatingStatus().mode, 'ready');
    service.close();
    const database = new DatabaseSync(databasePath, { readOnly: true });
    try {
      assert.deepEqual(database.prepare('SELECT sequence, from_version, to_version FROM schema_migrations').all().map((row) => ({ ...row })), [{ sequence: 1, from_version: 2, to_version: 3 }, { sequence: 2, from_version: 3, to_version: 4 }, { sequence: 3, from_version: 4, to_version: 5 }, { sequence: 4, from_version: 5, to_version: 6 }, { sequence: 5, from_version: 6, to_version: 7 }, { sequence: 6, from_version: 7, to_version: 8 }, { sequence: 7, from_version: 8, to_version: 9 }]);
    } finally { database.close(); }
    const manifest = JSON.parse(await readFile(path.join(resolveCommandCenterRecoveryMigrationPath(stateDir), 'manifest.json'), 'utf8'));
    assert.equal(manifest.state, 'committed');
    const priorRelease = expectedRollbackRelease(stateDir);
    const verification = verifyRollbackMaterial(stateDir, { snapshotId: manifest.snapshotId, priorRelease }, databasePath);
    assert.deepEqual(verification.priorRelease, priorRelease);
    assert.equal(verification.sourceSchema, 2);
  });
});

for (const schemaVersion of [3, 4, 5, 6, 7, 8]) test(`prepared schema-2 evidence resumes after process death at intermediate schema-${schemaVersion}`, async () => {
  await withState(async (stateDir) => {
    const databasePath = await seedMigratableSchema(stateDir, 2);
    const script = `
      import { openCommandCenterMetadataService } from ${JSON.stringify(new URL('../src/metadata/service.mjs', import.meta.url).href)};
      openCommandCenterMetadataService({ stateDir: process.argv[1],
        [Symbol.for('openclaw.command-center.test.migration-hooks')]: {
          beforeTransaction({ migration }) {
            if (migration.fromVersion === Number(process.argv[2])) process.kill(process.pid, 'SIGKILL');
          }
        }
      });`;
    const child = spawnSync(process.execPath, ['--input-type=module', '--eval', script, stateDir, String(schemaVersion)], { env: { ...process.env, NODE_ENV: 'test' }, encoding: 'utf8' });
    assert.notEqual(child.status, 0, child.stderr);
    const interrupted = new DatabaseSync(databasePath, { readOnly: true });
    try { assert.equal(interrupted.prepare('PRAGMA user_version').get().user_version, schemaVersion); } finally { interrupted.close(); }
    const recoveryDirectory = resolveCommandCenterRecoveryMigrationPath(stateDir);
    const snapshotPath = path.join(recoveryDirectory, 'metadata.sqlite.snapshot');
    const manifestPath = path.join(recoveryDirectory, 'manifest.json');
    const snapshotBytes = await readFile(snapshotPath);
    assert.equal(JSON.parse(await readFile(manifestPath, 'utf8')).state, 'prepared');
    const resumed = open({ stateDir });
    assert.equal(resumed.getOperatingStatus().mode, 'ready', JSON.stringify(resumed.getOperatingStatus()));
    assert.equal(resumed.getTopic('topic-rollback').paraCategory, 'area');
    resumed.close();
    assert.equal(JSON.parse(await readFile(manifestPath, 'utf8')).state, 'committed');
    assert.deepEqual(await readFile(snapshotPath), snapshotBytes);
  });
});

for (const schemaVersion of [2, 3, 4, 5, 6, 7, 8]) test(`direct schema-${schemaVersion} migration reconciles prepared recovery material after transaction boundaries`, async () => {
  for (const boundary of ['after-commit', 'before-commit']) {
    await withState(async (stateDir) => {
      const databasePath = await seedMigratableSchema(stateDir, schemaVersion);
      const args = [fileURLToPath(new URL('./fixtures/migration-crash.mjs', import.meta.url)), stateDir];
      if (boundary === 'before-commit') args.push('before-commit');
      const child = spawnSync(process.execPath, args, { env: { ...process.env, NODE_ENV: 'test' }, encoding: 'utf8' });
      assert.notEqual(child.status, 0, child.stderr);
      const manifestPath = path.join(resolveCommandCenterRecoveryMigrationPath(stateDir), 'manifest.json');
      assert.equal(JSON.parse(await readFile(manifestPath, 'utf8')).state, 'prepared');
      const snapshotPath = path.join(resolveCommandCenterRecoveryMigrationPath(stateDir), 'metadata.sqlite.snapshot');
      const snapshotBeforeRestart = await readFile(snapshotPath);
      const restarted = open({ stateDir });
      assert.equal(restarted.getOperatingStatus().mode, 'ready', `${boundary}: ${JSON.stringify(restarted.getOperatingStatus())}`);
      assert.equal(restarted.getTopic('topic-rollback').paraCategory, 'area');
      restarted.close();
      const database = new DatabaseSync(databasePath, { readOnly: true });
      try { assert.equal(database.prepare('PRAGMA user_version').get().user_version, 9); } finally { database.close(); }
      assert.equal(JSON.parse(await readFile(manifestPath, 'utf8')).state, 'committed');
      assert.deepEqual(await readFile(snapshotPath), snapshotBeforeRestart);
    });
  }
});

test('ordered v1 to v9 migration preserves application data and records contiguous ledger rows', async () => {
  await withState(async (stateDir) => {
    const databasePath = await seedV1(stateDir);
    const service = open({ stateDir });
    assert.deepEqual(service.getOperatingStatus(), { mode: 'ready', schemaVersion: 9, diagnostics: [], unavailableCapabilities: [] });
    assert.equal(service.getTopic('topic-migration').paraCategory, 'area');
    assert.equal(service.getPolicyVersion('policy-migration').digest, 'fictional-digest');
    service.close();

    let ledgerSnapshotId;
    const database = new DatabaseSync(databasePath, { readOnly: true });
    try {
      assert.equal(database.prepare('PRAGMA user_version').get().user_version, 9);
      const ledgerRows = database.prepare('SELECT sequence, migration_id, migration_digest, from_version, to_version, snapshot_id, applied_build FROM schema_migrations').all().map((row) => ({ ...row }));
      assert.equal(ledgerRows.length, 8);
      ledgerSnapshotId = ledgerRows[0].snapshot_id;
      assert.match(ledgerSnapshotId, /^sha256:[a-f0-9]{64}$/u);
      assert.deepEqual({ ...ledgerRows[0], snapshot_id: undefined }, {
        sequence: 1,
        migration_id: V1_TO_V2_MIGRATION_ID,
        migration_digest: V1_TO_V2_MIGRATION_DIGEST,
        from_version: 1,
        to_version: 2,
        snapshot_id: undefined,
        applied_build: '0.4.0'
      });
      assert.deepEqual({ ...ledgerRows[1], snapshot_id: undefined }, {
        sequence: 2,
        migration_id: V2_TO_V3_MIGRATION_ID,
        migration_digest: V2_TO_V3_MIGRATION_DIGEST,
        from_version: 2,
        to_version: 3,
        snapshot_id: undefined,
        applied_build: '0.4.0'
      });
      assert.deepEqual({ ...ledgerRows[2], snapshot_id: undefined }, {
        sequence: 3,
        migration_id: V3_TO_V4_MIGRATION_ID,
        migration_digest: V3_TO_V4_MIGRATION_DIGEST,
        from_version: 3,
        to_version: 4,
        snapshot_id: undefined,
        applied_build: '0.4.0'
      });
      assert.deepEqual({ ...ledgerRows[3], snapshot_id: undefined }, {
        sequence: 4,
        migration_id: V4_TO_V5_MIGRATION_ID,
        migration_digest: V4_TO_V5_MIGRATION_DIGEST,
        from_version: 4,
        to_version: 5,
        snapshot_id: undefined,
        applied_build: '0.4.0'
      });
      assert.deepEqual({ ...ledgerRows[4], snapshot_id: undefined }, {
        sequence: 5,
        migration_id: V5_TO_V6_MIGRATION_ID,
        migration_digest: MIGRATION_DIGEST,
        from_version: 5,
        to_version: 6,
        snapshot_id: undefined,
        applied_build: '0.4.0'
      });
      assert.deepEqual({ ...ledgerRows[5], snapshot_id: undefined }, {
        sequence: 6,
        migration_id: V6_TO_V7_MIGRATION_ID,
        migration_digest: V6_TO_V7_MIGRATION_DIGEST,
        from_version: 6,
        to_version: 7,
        snapshot_id: undefined,
        applied_build: '0.4.0'
      });
      assert.deepEqual({ ...ledgerRows[6], snapshot_id: undefined }, {
        sequence: 7,
        migration_id: V7_TO_V8_MIGRATION_ID,
        migration_digest: V7_TO_V8_MIGRATION_DIGEST,
        from_version: 7,
        to_version: 8,
        snapshot_id: undefined,
        applied_build: '0.4.0'
      });
      assert.deepEqual({ ...ledgerRows[7], snapshot_id: undefined }, {
        sequence: 8,
        migration_id: V8_TO_V9_MIGRATION_ID,
        migration_digest: V8_TO_V9_MIGRATION_DIGEST,
        from_version: 8,
        to_version: 9,
        snapshot_id: undefined,
        applied_build: '0.4.0'
      });
    } finally { database.close(); }

    const recoveryDirectory = resolveCommandCenterRecoveryMigrationPath(stateDir);
    assert.deepEqual((await readdir(recoveryDirectory)).sort(), ['manifest.json', 'metadata.sqlite.snapshot']);
    assert.equal((await stat(path.join(recoveryDirectory, 'metadata.sqlite.snapshot'))).isFile(), true);
    const manifest = JSON.parse(await readFile(path.join(recoveryDirectory, 'manifest.json'), 'utf8'));
    assert.equal(manifest.state, 'committed');
    assert.equal(manifest.snapshotId, ledgerSnapshotId);
    assert.equal(manifest.snapshotId, manifest.snapshot.sha256);
    assert.equal(manifest.snapshotFile, 'metadata.sqlite.snapshot');
    assert.equal(manifest.sourceRelease.package.version, '0.1.0');
    assert.equal(manifest.targetRelease.package.version, '0.4.0');
    const snapshotBytes = await readFile(path.join(recoveryDirectory, 'metadata.sqlite.snapshot'));

    const reopened = open({ stateDir });
    assert.deepEqual(reopened.getOperatingStatus(), { mode: 'ready', schemaVersion: 9, diagnostics: [], unavailableCapabilities: [] });
    reopened.close();
    assert.deepEqual(await readFile(path.join(recoveryDirectory, 'metadata.sqlite.snapshot')), snapshotBytes);
    assert.deepEqual((await readdir(path.dirname(databasePath))).filter((name) => !name.startsWith('.')), ['metadata.sqlite', 'recovery']);
  });
});

test('transactional migration failure leaves schema-v1 durable and retry reuses the published snapshot', async () => {
  await withState(async (stateDir) => {
    const databasePath = await seedV1(stateDir);
    let failure = true;
    const previousNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'test';
    let failed;
    try {
      failed = open({
        stateDir,
        [migrationTestHooks]: {
          beforeCommit() {
            if (failure) {
              failure = false;
              throw new Error('fictional transactional failure');
            }
          }
        }
      });
    } finally {
      if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previousNodeEnv;
    }
    assert.equal(failed.getOperatingStatus().mode, 'recovery-only');
    assert.equal(failed.getOperatingStatus().diagnostics[0].code, 'migration-failed');
    failed.close();

    const afterFailure = new DatabaseSync(databasePath, { readOnly: true });
    try {
      assert.equal(afterFailure.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
      assert.equal(afterFailure.prepare('PRAGMA user_version').get().user_version, 1);
      assert.equal(afterFailure.prepare("SELECT para_category FROM topics WHERE topic_id = 'topic-migration'").get().para_category, 'area');
      assert.equal(afterFailure.prepare("SELECT count(*) AS count FROM sqlite_schema WHERE name = 'schema_migrations'").get().count, 0);
    } finally { afterFailure.close(); }
    const recoveryDirectory = resolveCommandCenterRecoveryMigrationPath(stateDir);
    const snapshotBeforeRetry = await readFile(path.join(recoveryDirectory, 'metadata.sqlite.snapshot'));

    const recovered = open({ stateDir });
    assert.equal(recovered.getOperatingStatus().mode, 'ready');
    assert.equal(recovered.getTopic('topic-migration').paraCategory, 'area');
    recovered.close();
    assert.deepEqual(await readFile(path.join(recoveryDirectory, 'metadata.sqlite.snapshot')), snapshotBeforeRetry);
  });
});

test('a process interruption after the SQLite commit reconciles the prepared snapshot on restart', async () => {
  await withState(async (stateDir) => {
    const databasePath = await seedV1(stateDir);
    const child = spawnSync(process.execPath, [fileURLToPath(new URL('./fixtures/migration-crash.mjs', import.meta.url)), stateDir], {
      env: { ...process.env, NODE_ENV: 'test' },
      encoding: 'utf8'
    });
    assert.notEqual(child.status, 0, child.stderr);

    const committedDatabase = new DatabaseSync(databasePath, { readOnly: true });
    try { assert.equal(committedDatabase.prepare('PRAGMA user_version').get().user_version, 9); } finally { committedDatabase.close(); }
    const recoveryDirectory = resolveCommandCenterRecoveryMigrationPath(stateDir);
    assert.equal(JSON.parse(await readFile(path.join(recoveryDirectory, 'manifest.json'), 'utf8')).state, 'prepared');

    const restarted = open({ stateDir });
    assert.equal(restarted.getOperatingStatus().mode, 'ready');
    restarted.close();
    assert.equal(JSON.parse(await readFile(path.join(recoveryDirectory, 'manifest.json'), 'utf8')).state, 'committed');
  });
});

test('a process interruption inside the SQLite transaction rolls back cleanly and reuses the snapshot on restart', async () => {
  await withState(async (stateDir) => {
    const databasePath = await seedV1(stateDir);
    const child = spawnSync(process.execPath, [fileURLToPath(new URL('./fixtures/migration-crash.mjs', import.meta.url)), stateDir, 'before-commit'], {
      env: { ...process.env, NODE_ENV: 'test' },
      encoding: 'utf8'
    });
    assert.notEqual(child.status, 0, child.stderr);

    const recoveryDirectory = resolveCommandCenterRecoveryMigrationPath(stateDir);
    const snapshotBeforeRestart = await readFile(path.join(recoveryDirectory, 'metadata.sqlite.snapshot'));
    assert.equal(JSON.parse(await readFile(path.join(recoveryDirectory, 'manifest.json'), 'utf8')).state, 'prepared');

    const restarted = open({ stateDir });
    assert.equal(restarted.getOperatingStatus().mode, 'ready');
    assert.equal(restarted.getTopic('topic-migration').paraCategory, 'area');
    restarted.close();
    assert.deepEqual(await readFile(path.join(recoveryDirectory, 'metadata.sqlite.snapshot')), snapshotBeforeRestart);

    const migratedDatabase = new DatabaseSync(databasePath, { readOnly: true });
    try {
      assert.equal(migratedDatabase.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
      assert.equal(migratedDatabase.prepare('PRAGMA user_version').get().user_version, 9);
      assert.equal(migratedDatabase.prepare('SELECT count(*) AS count FROM schema_migrations').get().count, 8);
    } finally { migratedDatabase.close(); }
  });
});

test('an obstructed pre-migration recovery path blocks migration without changing schema 1', async () => {
  await withState(async (stateDir) => {
    const databasePath = await seedV1(stateDir);
    const before = await readFile(databasePath);
    const recoveryDirectory = resolveCommandCenterRecoveryMigrationPath(stateDir);
    await mkdir(path.dirname(recoveryDirectory), { recursive: true });
    await mkdir(recoveryDirectory);

    const blocked = open({ stateDir });
    assert.equal(blocked.getOperatingStatus().mode, 'recovery-only');
    assert.equal(blocked.getOperatingStatus().diagnostics[0].code, 'recovery-material-missing');
    blocked.close();
    assert.deepEqual(await readFile(databasePath), before);
  });
});

test('a linked recovery path cannot publish snapshot material outside the plugin state tree', async () => {
  await withState(async (stateDir) => {
    const databasePath = await seedV1(stateDir);
    const outside = await mkdtemp(path.join(os.tmpdir(), 'command-center-outside-recovery-'));
    try {
      const migrationDirectory = resolveCommandCenterRecoveryMigrationPath(stateDir);
      const recoveryDirectory = path.dirname(path.dirname(migrationDirectory));
      await mkdir(path.dirname(recoveryDirectory), { recursive: true });
      await symlink(outside, recoveryDirectory, process.platform === 'win32' ? 'junction' : 'dir');

      const blocked = open({ stateDir });
      assert.equal(blocked.getOperatingStatus().mode, 'recovery-only');
      assert.equal(blocked.getOperatingStatus().diagnostics[0].code, 'recovery-material-obstructed');
      blocked.close();
      assert.deepEqual(await readdir(outside), []);

      const sourceDatabase = new DatabaseSync(databasePath, { readOnly: true });
      try {
        assert.equal(sourceDatabase.prepare('PRAGMA user_version').get().user_version, 1);
        assert.equal(sourceDatabase.prepare("SELECT count(*) AS count FROM sqlite_schema WHERE name = 'schema_migrations'").get().count, 0);
      } finally { sourceDatabase.close(); }
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });
});

test('fresh schema-9 storage does not invent a migration snapshot and can reopen after a successful commit', async () => {
  await withState(async (stateDir) => {
    const service = open({ stateDir });
    assert.equal(service.getOperatingStatus().schemaVersion, 9);
    service.close();
    assert.deepEqual(await readdir(path.dirname(resolveCommandCenterDatabasePath(stateDir))), ['metadata.sqlite']);
    const reopened = open({ stateDir });
    assert.equal(reopened.getOperatingStatus().mode, 'ready');
    reopened.close();
  });
});
