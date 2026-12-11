// Older decisions were keyed by the exact public message ID.
export function selectSmsProtection(records, { messageId, providerRowKey }) {
  return records.find(record => record.messageId === providerRowKey)
    ?? records.find(record => record.messageId === messageId);
}
