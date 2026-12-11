import { createHash } from 'node:crypto';
import { canonicalEntityIdentifier } from './entity-identifier-matching.mjs';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const isContactDigest = value => typeof value === 'string' && /^[0-9a-f]{64}$/u.test(value);
const text = (value, limit) => typeof value === 'string' && value.length <= limit && value.length > 0
  && value.trim() === value && !/[\u0000-\u001f\u007f]/u.test(value);

export function normalizeContactEvidence(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  if (input.sourceKind === 'email') {
    const { sourceKind, sourceExternalId, sourceVersion, outcomeId, noteRevision } = input;
    if (Object.keys(input).length !== 5 || !text(sourceExternalId, 500)
      || ![sourceVersion, outcomeId, noteRevision].every(value => text(value, 300))) return null;
    return { sourceKind, sourceExternalId, sourceVersion, outcomeId, noteRevision };
  }
  if (input.sourceKind === 'sms') {
    const { sourceKind, sourceId, messageId, messageRevision } = input;
    if (Object.keys(input).length !== 4 || ![sourceId, messageId, messageRevision].every(isContactDigest)) return null;
    return { sourceKind, sourceId, messageId, messageRevision };
  }
  return null;
}

export function contactObservation(evidence, { account, originalId, role, address, timestamp }) {
  const kind = evidence.sourceKind === 'email' ? 'email-address' : 'phone-number';
  const value = canonicalEntityIdentifier(kind, address);
  if (!value) return null;
  const scope = digest(['contact-scope-v1', evidence.sourceKind, account]);
  const key = digest(['contact-assignment-v1', scope, role, kind, value]);
  return { key, scope, role, kind, value, occurredOn: timestamp.slice(0, 10), evidence,
    evidenceRevision: digest(['contact-evidence-v1', evidence, scope, originalId, role, value, timestamp]) };
}
