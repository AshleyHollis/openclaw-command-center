import { createHash } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { readPreservedSourceFile } from '../migration/preservation-bundle.mjs';
import { sourceError } from './errors.mjs';

const unavailable = () => sourceError('capability-unavailable', 'The Entity history source is unavailable.');
const sha256 = value => createHash('sha256').update(value).digest('hex');
const hex = value => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
const text = (value, max = 300) => typeof value === 'string' && value.trim() === value && value.length > 0 && value.length <= max;
const closed = (value, allowed) => value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).every(key => allowed.includes(key));
const entityKey = entity => JSON.stringify([entity.kind, entity.agentId, entity.vaultId, entity.recordId]);
const validEntity = entity => closed(entity, ['kind', 'agentId', 'vaultId', 'recordId'])
  && ['person', 'company'].includes(entity.kind) && text(entity.agentId)
  && text(entity.vaultId) && text(entity.recordId);

function parseCatalog(bytes) {
  const file = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  if (!closed(file, ['schemaVersion', 'entries']) || file.schemaVersion !== 1
      || !Array.isArray(file.entries) || file.entries.length > 8) throw unavailable();
  const catalog = new Map();
  let scope;
  for (const entry of file.entries) {
    if (!closed(entry, ['entity', 'label', 'bindings', 'relatedWork', 'claimPurpose'])
        || !validEntity(entry.entity) || !text(entry.label, 200)
        || !Array.isArray(entry.bindings) || entry.bindings.length < 1 || entry.bindings.length > 24
        || !Array.isArray(entry.relatedWork) || entry.relatedWork.length > 12
        || (entry.claimPurpose !== undefined && !text(entry.claimPurpose, 200))) throw unavailable();
    if (entry.bindings.some(binding => !closed(binding, ['id', 'topicId', 'referenceId', 'path', 'kind',
      'date', 'label', 'sourceKind', 'evidencePath', 'recordId', 'recordHash', 'evidenceSha256', 'startLine', 'endLine', 'claim', 'aliases', 'relationships']))) throw unavailable();
    const bindingIds = new Set(entry.bindings.map(binding => binding.id));
    if (entry.relatedWork.some(work => !closed(work, ['bindingId', 'loopId', 'stableSubjectId'])
        || !bindingIds.has(work.bindingId) || !text(work.loopId) || !text(work.stableSubjectId))
        || new Set(entry.relatedWork.map(work => work.loopId)).size !== entry.relatedWork.length) throw unavailable();
    const nextScope = JSON.stringify([entry.entity.agentId, entry.entity.vaultId]);
    if (scope !== undefined && nextScope !== scope) throw unavailable();
    scope = nextScope;
    const key = entityKey(entry.entity);
    if (catalog.has(key)) throw unavailable();
    catalog.set(key, { ...entry, bindings: entry.bindings.map(binding => ({ ...binding, entity: entry.entity })) });
  }
  return catalog;
}

export function createEntityHistoryCatalog(config) {
  const configured = config !== undefined;
  function revision() {
    if (!configured) return null;
    const { root } = config;
    const file = path.join(root, 'entity-history.json');
    if (realpathSync(root) !== root || realpathSync(file) !== file) throw unavailable();
    const stat = lstatSync(file, { bigint: true });
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 256n * 1024n) throw unavailable();
    return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs];
  }
  async function read(assertCurrent) {
    assertCurrent();
    if (!configured) return new Map();
    try {
      const { root, expectedSha256 } = config;
      if (!path.isAbsolute(root) || path.resolve(root) !== root || !hex(expectedSha256)) throw unavailable();
      const stat = await lstat(root);
      if (!stat.isDirectory() || stat.isSymbolicLink() || await realpath(root) !== root) throw unavailable();
      const bytes = await readPreservedSourceFile(root, 'entity-history.json', 256 * 1024);
      if (sha256(bytes) !== expectedSha256) throw unavailable();
      const result = parseCatalog(bytes);
      assertCurrent();
      return result;
    } catch (error) {
      if (error?.code === 'unauthenticated') throw error;
      throw unavailable();
    }
  }
  return {
    configured,
    async prepare(assertCurrent) {
      try {
        const before = revision();
        const entries = [...(await read(assertCurrent)).values()];
        const assertCatalog = () => {
          assertCurrent();
          try { if (!isDeepStrictEqual(revision(), before)) throw unavailable(); }
          catch { throw unavailable(); }
        };
        assertCatalog();
        return { entries, assertCurrent: assertCatalog };
      } catch (error) {
        if (error?.code === 'unauthenticated') throw error;
        throw unavailable();
      }
    },
    async list(assertCurrent) { return [...(await read(assertCurrent)).values()]; },
    async find(entity, assertCurrent) {
      if (!validEntity(entity)) throw sourceError('invalid-request', 'Invalid Entity identity.');
      return (await read(assertCurrent)).get(entityKey(entity)) ?? null;
    }
  };
}
