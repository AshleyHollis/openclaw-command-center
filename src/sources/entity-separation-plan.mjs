import { sourceError } from './errors.mjs';

const rolesByKind = Object.freeze({
  'source-role': ['sender', 'recipient', 'referenced-subject', 'document-issuer', 'business-company'],
  affiliation: ['person', 'company'],
  'contact-assignment': ['sender', 'recipient', 'referenced-subject'],
  claim: ['assertion', 'correction', 'preference']
});
const witnessKinds = new Set(['prior-association', 'verified-attribution', 'protected-correction', 'keep-separate']);
const text = value => typeof value === 'string' && value.length > 0 && value.length <= 300
  && value.trim() === value && !/[\u0000-\u001f\u007f]/u.test(value);
const shape = (value, names) => value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).length === names.length && names.every(name => Object.hasOwn(value, name));
export const isEntitySeparationTarget = value => shape(value, ['kind', 'id', 'role', 'revision'])
  && text(value.id) && typeof value.kind === 'string' && Object.hasOwn(rolesByKind, value.kind) && rolesByKind[value.kind].includes(value.role)
  && Number.isSafeInteger(value.revision) && value.revision >= 1;
const key = ({ kind, id, role }) => JSON.stringify([kind, id, role]);
const order = (left, right) => left < right ? -1 : left > right ? 1 : 0;
const invalid = () => sourceError('invalid-request', 'Invalid Entity separation planning input.');

// Owner-admitted witnesses are scoped to each exact role or claim. A prior
// association only qualifies when its original lineage still establishes the
// subject of the current item. The caller supplies only applicable protections.
export function planEntitySeparation(input) {
  if (!shape(input, ['survivorId', 'absorbedId', 'items']) || ![input.survivorId, input.absorbedId].every(text)
    || input.survivorId === input.absorbedId || !Array.isArray(input.items) || input.items.length > 100) throw invalid();
  const members = [input.survivorId, input.absorbedId].sort();
  const memberIds = new Set(members);
  const items = new Map();
  for (const item of input.items) {
    if (!shape(item, ['target', 'witnesses']) || !isEntitySeparationTarget(item.target) || !Array.isArray(item.witnesses) || item.witnesses.length > 16) {
      throw invalid();
    }
    const itemKey = key(item.target);
    if (items.has(itemKey)) throw invalid();
    const witnesses = new Set();
    for (const witness of item.witnesses) {
      if (!shape(witness, ['kind', 'entityId', 'witnessId']) || !witnessKinds.has(witness.kind)
        || !memberIds.has(witness.entityId) || !text(witness.witnessId)
        || witnesses.has(witness.witnessId)) throw invalid();
      witnesses.add(witness.witnessId);
    }
    items.set(itemKey, item);
  }

  return [...items.keys()].sort(order).map(itemKey => {
    const { target, witnesses } = items.get(itemKey);
    const corrections = witnesses.filter(witness => witness.kind === 'protected-correction');
    const origin = witnesses.filter(witness => ['prior-association', 'verified-attribution'].includes(witness.kind));
    const exclusions = witnesses.filter(witness => witness.kind === 'keep-separate');
    const deciding = corrections.length ? corrections : origin;
    const eligible = [...new Set(deciding.map(witness => witness.entityId))].sort();
    const blocked = new Set(exclusions.map(witness => witness.entityId));
    const cited = [...new Set([...deciding, ...exclusions].map(witness => witness.witnessId))].sort();
    const unresolved = reason => ({
      target: { ...target }, status: 'unresolved', reason,
      candidateEntityIds: members.filter(entityId => !blocked.has(entityId)),
      witnessIds: cited
    });
    if (!eligible.length) return unresolved(exclusions.length ? 'protected-identity' : 'missing-identity-evidence');
    if (eligible.some(entityId => blocked.has(entityId)) || corrections.length && eligible.length > 1) {
      return unresolved('protected-identity');
    }
    if (eligible.length > 1) return unresolved('ambiguous-identity-evidence');
    return { target: { ...target }, status: 'allocated', entityId: eligible[0], witnessIds: cited };
  });
}
