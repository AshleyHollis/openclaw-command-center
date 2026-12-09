import { sourceError } from './errors.mjs';

const fields = new Set(['phone', 'email', 'address', 'employment']);
const kinds = new Set(['assertion', 'correction', 'preference']);
const boundedText = value => typeof value === 'string' && value.trim() === value && value.length > 0 && value.length <= 200;
const day = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/u.test(value)
  && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
const optionalDay = value => value === null || day(value);
const invalid = () => sourceError('invalid-request', 'Invalid scoped Entity claim projection.');
const badOwnerInput = () => sourceError('capability-unavailable', 'The protected Entity claims are unavailable.');

function claimRow(row, visibleIds) {
  const claim = row.claim;
  if (!claim || !kinds.has(claim.kind) || !fields.has(claim.field)
      || !boundedText(claim.lineageId) || !boundedText(claim.slot) || !(boundedText(claim.purpose) || (claim.kind === 'assertion' && claim.purpose === null))
      || !optionalDay(claim.from) || !optionalDay(claim.until) || (claim.from && claim.until && claim.from >= claim.until)
      || (claim.kind === 'assertion' ? claim.targetLineageId !== undefined : !boundedText(claim.targetLineageId))
      || (claim.derivedFromBindingId !== undefined && (!boundedText(claim.derivedFromBindingId) || claim.derivedFromBindingId === row.id))
      || (claim.kind === 'preference' ? claim.value !== undefined : !boundedText(claim.value))) throw badOwnerInput();
  return {
    bindingId: row.id, recordId: row.recordId, recordHash: row.recordHash, observedDate: row.date,
    kind: claim.kind, field: claim.field, slot: claim.slot, purpose: claim.purpose,
    lineageId: claim.lineageId, from: claim.from, until: claim.until,
    origin: claim.derivedFromBindingId === undefined ? 'original' : 'derived-copy',
    ...(visibleIds.has(claim.derivedFromBindingId) ? { derivedFromBindingId: claim.derivedFromBindingId } : {}),
    ...(claim.value === undefined ? {} : { value: claim.value }),
    ...(claim.targetLineageId === undefined ? {} : { targetLineageId: claim.targetLineageId })
  };
}

export function assertCatalogEntityClaim(row) {
  claimRow(row, new Set());
}

// The Source Service calls this with admitted evidence only. A half-open
// interval means "applicable from this day until before that day"; a null
// start means unknown and can never establish a current value. A null end is
// open-ended. Observed or imported dates carry no applicability authority.
export function projectAuthorizedEntityClaims(rows, scope) {
  if (!scope || Object.keys(scope).length !== 2 || !day(scope.asOf) || !boundedText(scope.purpose)) throw invalid();
  const visibleIds = new Set(rows.map(row => row.id));
  const history = rows.filter(row => row.claim !== undefined).map(row => claimRow(row, visibleIds))
    .filter(item => item.purpose === scope.purpose || item.purpose === null);
  const lineage = new Map();
  for (const item of history) {
    const { bindingId, recordId, recordHash, observedDate, origin, derivedFromBindingId, ...meaning } = item;
    const previous = lineage.get(item.lineageId);
    if (previous && JSON.stringify(previous.meaning) !== JSON.stringify(meaning)) throw badOwnerInput();
    if (derivedFromBindingId) {
      const originRow = history.find(other => other.bindingId === derivedFromBindingId);
      if (originRow && (originRow.origin !== 'original' || originRow.lineageId !== item.lineageId)) throw badOwnerInput();
    }
    if (origin === 'original' && previous?.item.origin === 'original') throw badOwnerInput();
    if (!previous || origin === 'original') lineage.set(item.lineageId, { item, meaning });
  }

  const applies = item => item.from !== null && item.from <= scope.asOf
    && (item.until === null || item.until > scope.asOf);
  const unique = [...lineage.values()].map(({ item }) => item);
  const active = unique.filter(item => item.origin === 'original' && applies(item));
  const assertions = active.filter(item => item.kind === 'assertion');
  const corrections = active.filter(item => item.kind === 'correction');
  const sameSlot = (a, b) => a.field === b.field && a.slot === b.slot;
  const resolved = assertions.flatMap(assertion => {
    const applicable = corrections.filter(item => item.targetLineageId === assertion.lineageId && sameSlot(item, assertion));
    return applicable.length ? applicable : [assertion];
  });
  const preferenceTargets = new Set();
  for (const preference of active.filter(item => item.kind === 'preference')) {
    if (resolved.some(item => item.lineageId === preference.targetLineageId && sameSlot(item, preference))) {
      preferenceTargets.add(preference.targetLineageId);
    }
  }
  const current = resolved.map(item => ({
    ...item,
    preferred: preferenceTargets.has(item.lineageId),
    conflicting: resolved.some(other => sameSlot(item, other) && other.value !== item.value)
  }));
  const uncertainty = unique.filter(item => item.from === null)
    .map(item => ({ lineageId: item.lineageId, reason: 'unknown-effective-date' }));
  return { asOf: scope.asOf, purpose: scope.purpose, current, history, uncertainty };
}
