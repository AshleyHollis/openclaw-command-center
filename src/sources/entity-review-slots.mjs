import { digest } from '../attention/contracts.mjs';

const slot = (kind, id, role, revision) => ({ kind, id, role, revision });
const source = (identity, role, revision) => slot('source-role', digest(identity), role, revision);
export const entityReviewSlotKey = ({ kind, id, role }) => JSON.stringify([kind, id, role]);

export const entityReviewSlots = Object.freeze({
  email: ({ sourceExternalId, sourceVersion, quoteId, revision, quoteRevision, companyEmail }) => quoteId
    ? source(['outlook-quote', quoteId], 'document-issuer', quoteRevision ?? revision)
    : source([companyEmail ? 'email-company' : 'email', sourceExternalId, sourceVersion], companyEmail ? 'business-company' : 'sender', revision),
  messenger: ({ historyId, messageId, revision }) => source(['messenger', historyId, messageId], 'sender', revision),
  sms: ({ sourceId, messageId, revision }, direction) => source(['sms', sourceId, messageId], direction === 'sent' ? 'recipient' : 'sender', revision),
  document: ({ referenceId, revision }) => source(['filed-document', referenceId], 'document-issuer', revision),
  contact: ({ assignmentId, revision, role }) => slot('contact-assignment', assignmentId, role, revision),
  affiliation: ({ affiliationId, personId, revision }, entityId) => slot('affiliation', affiliationId,
    personId === entityId ? 'person' : 'company', revision),
  catalog: binding => {
    const id = digest(['catalog-evidence', binding]);
    return binding.claim ? slot('claim', id, binding.claim.kind, 1) : slot('source-role', id, 'referenced-subject', 1);
  }
});
