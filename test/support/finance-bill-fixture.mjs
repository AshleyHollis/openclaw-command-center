import { randomUUID } from 'node:crypto';

export function seedFinanceBill(metadata, overrides = {}) {
  const identity = randomUUID();
  return metadata.ingestIncomingMessage({ schemaVersion: 1, logicalOperationId: identity, message: {
    schemaVersion: 1, channel: 'email', source: { system: 'fictional-mail', externalId: identity, version: 'fixture-v1' },
    occurredAt: '2026-10-20T02:00:00.000Z', observedAt: '2026-10-20T02:00:00.000Z',
    historicalBaseline: false, disposition: 'confirmed-obligation', requestKind: 'payment', explicitRequest: true,
    summary: 'Original evidence for the fictional utility bill.', payee: 'Example Utilities', purpose: 'fictional invoice',
    currency: 'AUD', amount: 25_000, dueAt: '2026-11-21T18:00:00.000Z',
    attachmentIds: [], evidenceSelectors: ['body:amount'], ...overrides
  } });
}
