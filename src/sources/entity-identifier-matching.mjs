import { sourceError } from './errors.mjs';

const sourceKinds = new Set(['email', 'messenger', 'sms', 'document', 'knowledge']);
const roles = new Set(['sender', 'recipient', 'referenced-subject', 'document-issuer']);
const identifierKinds = new Set(['email-address', 'phone-number', 'customer-account-reference']);
const verificationKinds = new Set(['owner-verified-assignment', 'explicitly-confirmed-assignment', 'unverified']);
const protections = new Set(['keep-separate', 'identity-correction']);

const text = value => typeof value === 'string' && value.length > 0 && value.length <= 300
  && value.trim() === value && !/[\u0000-\u001f\u007f]/u.test(value);
const fields = (value, names) => value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).length === names.length && names.every(name => Object.hasOwn(value, name));
const day = value => value === null || typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/u.test(value)
  && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
const list = (value, max, check) => Array.isArray(value) && value.length <= max && Array.from(value).every(check);
const invalid = () => sourceError('invalid-request', 'Invalid Entity identifier matching evidence.');

const originalFields = ['sourceKind', 'sourceScope', 'id', 'revision'];
const original = value => fields(value, originalFields)
  && sourceKinds.has(value.sourceKind) && [value.sourceScope, value.id, value.revision].every(text);
const entity = value => fields(value, ['entityId', 'revision', 'kind']) && text(value.entityId)
  && Number.isSafeInteger(value.revision) && value.revision > 0 && ['person', 'company'].includes(value.kind);
const verified = value => value.verification !== 'unverified';

// Canonicalization is limited to the admitted first forms. The owner still
// supplies the account and issuer scopes and the proof of assignment.
export function canonicalEntityIdentifier(kind, value) {
  if (!text(value)) return null;
  if (kind === 'phone-number') return /^\+[1-9]\d{1,14}$/u.test(value) ? value : null;
  if (kind === 'customer-account-reference') return value;
  if (kind !== 'email-address') return null;
  const parts = value.split('@');
  if (parts.length !== 2) return null;
  const [local, domain] = parts;
  if (local.length > 64 || !local.split('.').every(label => /^[A-Za-z0-9!#$%&'*+\-/=?^_`{|}~]+$/u.test(label))
    || domain.length > 253 || !domain.split('.').every(label => /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/u.test(label))) return null;
  return local + '@' + domain.toLowerCase();
}

const identifierFields = ['kind', 'issuer', 'accountScope', 'role', 'value', 'verification', 'witnessId', 'from', 'until'];
const identifierKey = ({ kind, issuer, accountScope, role, value }) => JSON.stringify([kind, issuer, accountScope, role, value]);
const identifier = value => fields(value, identifierFields)
  && identifierKinds.has(value.kind) && roles.has(value.role) && [value.issuer, value.accountScope, value.value, value.witnessId].every(text)
  && verificationKinds.has(value.verification) && day(value.from) && day(value.until)
  && (!value.from || !value.until || value.from < value.until)
  && (!verified(value) || canonicalEntityIdentifier(value.kind, value.value) === value.value);
const confirmation = value => fields(value, ['original', 'role', 'entity', 'witnessId'])
  && original(value.original) && roles.has(value.role) && entity(value.entity) && text(value.witnessId);
const protection = value => fields(value, ['decisionId', 'entityId', 'kind'])
  && protections.has(value.kind) && [value.decisionId, value.entityId].every(text);

// Without an observation day, only overlapping periods could ever be a match.
// With a day, a known bound can exclude evidence even when its start is unknown.
function applicable(left, right, occurredOn) {
  const starts = [left.from, right.from].filter(Boolean).sort();
  const ends = [left.until, right.until].filter(Boolean).sort();
  const from = starts.at(-1);
  const until = ends[0];
  if (from && until && from >= until) return false;
  if (occurredOn && (from && occurredOn < from || until && occurredOn >= until)) return false;
  return occurredOn && left.from && right.from ? true : null;
}

// Internal pure helper. Owner-admitted witnesses only. An input object cannot
// assert read authority, verify an assignment, or authorize publishing a link.
export function matchEntityIdentifiers(input) {
  if (!fields(input, ['instanceId', 'original', 'role', 'occurredOn', 'identifiers', 'confirmations', 'candidates', 'protections'])
    || !text(input.instanceId) || !original(input.original) || !roles.has(input.role) || !day(input.occurredOn)
    || !list(input.identifiers, 16, identifier) || !list(input.confirmations, 16, confirmation)
    || !list(input.candidates, 100, candidate => fields(candidate, ['entity', 'identifiers'])
      && entity(candidate.entity) && list(candidate.identifiers, 16, identifier))
    || !list(input.protections, 100, protection)) throw invalid();

  const candidates = new Map(input.candidates.map(candidate => [candidate.entity.entityId, {
    ...candidate, witnesses: new Set(), unknown: false
  }]));
  if (candidates.size !== input.candidates.length) throw invalid();
  for (const item of input.confirmations) {
    if (item.role !== input.role || !originalFields.every(field => item.original[field] === input.original[field])) continue;
    const candidate = candidates.get(item.entity.entityId);
    if (!candidate || candidate.entity.revision !== item.entity.revision || candidate.entity.kind !== item.entity.kind) {
      throw sourceError('conflict', 'The exact Entity confirmation is no longer current.');
    }
    candidate.witnesses.add(item.witnessId);
  }

  const observed = new Map();
  for (const item of input.identifiers) {
    if (item.role !== input.role || !verified(item)) continue;
    const key = identifierKey(item);
    if (!observed.has(key)) observed.set(key, []);
    observed.get(key).push(item);
  }
  for (const candidate of candidates.values()) {
    for (const assignment of candidate.identifiers) {
      if (!verified(assignment)) continue;
      for (const item of observed.get(identifierKey(assignment)) ?? []) {
        const applicableNow = applicable(item, assignment, input.occurredOn);
        if (applicableNow === null) candidate.unknown = true;
        if (applicableNow) {
          candidate.witnesses.add(item.witnessId);
          candidate.witnesses.add(assignment.witnessId);
        }
      }
    }
  }

  const possible = [...candidates.keys()].sort().map(id => candidates.get(id)).filter(item => item.witnesses.size || item.unknown);
  if (!possible.length) return { status: 'unmatched' };
  const exact = possible.filter(item => item.witnesses.size);
  const review = reason => ({ status: 'review-needed', reason, entities: possible.map(item => ({ ...item.entity })) });
  const protectedIds = new Set(input.protections.map(item => item.entityId));
  if (possible.some(item => protectedIds.has(item.entity.entityId))) return review('protected-identity');
  if (exact.length > 1) return review('multiple-entities');
  if (!exact.length || possible.length > 1) return review('unknown-applicability');
  return { status: 'match', entity: { ...exact[0].entity }, witnessIds: [...exact[0].witnesses].sort() };
}
