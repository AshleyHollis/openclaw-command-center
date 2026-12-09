const tables = Object.freeze({
  email: { table: 'entity_email_sender_revisions', keys: { source_external_id: 'sourceExternalId', source_version: 'sourceVersion' },
    copy: ['outcome_id'], owner: 'entity_id' },
  emailCompany: { table: 'entity_email_company_revisions', keys: { source_external_id: 'sourceExternalId', source_version: 'sourceVersion' },
    copy: ['outcome_id', 'note_revision'], owner: 'entity_id' },
  quote: { table: 'entity_quote_issuer_revisions', keys: { quote_id: 'quoteId' }, owner: 'company_id',
    copy: ['source_external_id', 'source_version', 'outcome_id', 'mailbox_id', 'message_id', 'attachment_id',
      'attachment_hash', 'attachment_name', 'quote_day'] },
  messenger: { table: 'entity_messenger_sender_revisions', keys: { history_id: 'historyId', message_id: 'messageId' },
    copy: ['message_revision', 'message_day'], owner: 'entity_id' },
  sms: { table: 'entity_sms_correspondent_revisions', keys: { source_id: 'sourceId', message_id: 'messageId' },
    copy: ['message_revision'], owner: 'entity_id' },
  document: { table: 'entity_filed_document_revisions', keys: { reference_id: 'referenceId' },
    copy: ['topic_id', 'relative_path', 'document_revision', 'document_kind', 'document_day'], owner: 'company_id' },
  contact: { table: 'entity_contact_assignment_revisions', keys: { assignment_id: 'assignmentId' }, owner: 'entity_id',
    copy: ['contact_key', 'source_scope', 'identifier_kind', 'role', 'from_day', 'until_day', 'evidence_json', 'evidence_revision', 'withdrawn'] },
  person: { table: 'entity_affiliation_revisions', keys: { affiliation_id: 'affiliationId' }, owner: 'person_id',
    copy: ['company_id', 'relationship', 'from_day', 'until_day'] },
  company: { table: 'entity_affiliation_revisions', keys: { affiliation_id: 'affiliationId' }, owner: 'company_id',
    copy: ['person_id', 'relationship', 'from_day', 'until_day'] }
});

export function appendEntityAllocationEffect(db, { kind, item, entityId: assertedEntityId }, target, destination, operatorId) {
  const type = kind === 'affiliation' ? target.role
    : kind === 'email' ? item.quoteId ? 'quote' : item.companyEmail ? 'emailCompany' : 'email' : kind;
  const storage = tables[type];
  if (!storage || item.revision !== target.revision) return false;
  const { table, keys, owner, copy } = storage;
  const columns = [...Object.keys(keys), ...copy];
  const equality = Object.keys(keys).map(key => `newer.${key} = original.${key}`).join(' AND ');
  const match = Object.keys(keys).map(key => `original.${key} = ?`).join(' AND ');
  const extra = type === 'contact' ? ', operator_id' : '';
  const values = [destination, ...(extra ? [operatorId] : []), ...Object.values(keys).map(key => item[key]), assertedEntityId, item.revision];
  let distinct = '';
  if (type === 'contact') {
    distinct = `AND original.withdrawn = 0 AND NOT EXISTS (
      SELECT 1 FROM ${table} AS candidate WHERE candidate.entity_id = ? AND candidate.contact_key = original.contact_key
        AND candidate.assignment_id <> original.assignment_id AND candidate.withdrawn = 0
        AND (candidate.until_day IS NULL OR candidate.until_day > original.from_day)
        AND (original.until_day IS NULL OR candidate.from_day < original.until_day)
        AND NOT EXISTS (SELECT 1 FROM ${table} AS newer WHERE newer.assignment_id = candidate.assignment_id
          AND newer.revision > candidate.revision))`;
  } else if (kind === 'affiliation') {
    const other = type === 'person' ? 'company_id' : 'person_id';
    distinct = `AND NOT EXISTS (SELECT 1 FROM ${table} AS candidate WHERE candidate.${owner} = ?
      AND candidate.${other} = original.${other} AND candidate.relationship = original.relationship
      AND candidate.from_day IS original.from_day AND candidate.until_day IS original.until_day
      AND candidate.affiliation_id <> original.affiliation_id AND NOT EXISTS (
        SELECT 1 FROM ${table} AS newer WHERE newer.affiliation_id = candidate.affiliation_id
          AND newer.revision > candidate.revision))`;
  }
  if (distinct) values.push(destination);
  return db.prepare(`INSERT INTO ${table} (${columns.join(', ')}, ${owner}, revision${extra})
    SELECT ${columns.map(column => 'original.' + column).join(', ')}, ?, original.revision + 1${extra ? ', ?' : ''}
    FROM ${table} AS original WHERE ${match} AND original.${owner} = ? AND original.revision = ?
      AND NOT EXISTS (SELECT 1 FROM ${table} AS newer WHERE ${equality} AND newer.revision > original.revision)
      ${distinct}`)
    .run(...values).changes === 1;
}
