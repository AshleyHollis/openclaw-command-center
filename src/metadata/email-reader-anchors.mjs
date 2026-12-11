// Locator operation IDs append a lowercase hexadecimal digest after their source-version
// prefix. Compare the complete prefix range so SQLite can use the journal's primary key.
export function emailReaderGraphAnchors(prefix) {
  return `SELECT json_extract(result_identity, '$.graph.mailboxId') AS mailboxId,
      json_extract(result_identity, '$.graph.immutableMessageId') AS immutableMessageId,
      MIN(json_extract(result_identity, '$.graph.sentDay')) AS firstDay,
      MAX(json_extract(result_identity, '$.graph.sentDay')) AS lastDay
    FROM operation_journal
    WHERE logical_operation_id >= ${prefix} AND logical_operation_id < (${prefix} || 'g')
      AND operation_kind = 'email-reader.locator.v1' AND state = 'applied'
      AND json_type(result_identity, '$.graph') IS NOT NULL
    GROUP BY mailboxId, immutableMessageId LIMIT 2`;
}
