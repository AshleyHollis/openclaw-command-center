import { createHash } from 'node:crypto';

export const isGraphReadId = value => typeof value === 'string' && /^[A-Za-z0-9_+=/-]{1,1000}$/u.test(value);

export function normalizeGraphReaderLocation(input, status, fail) {
  if (input === undefined) return undefined;
  if (status !== 'available' || !input || typeof input !== 'object' || Array.isArray(input)
    || Object.keys(input).some(key => !['mailboxId', 'immutableMessageId', 'sentDay'].includes(key))
    || !Object.hasOwn(input, 'mailboxId') || !Object.hasOwn(input, 'immutableMessageId')
    || !isGraphReadId(input.mailboxId) || !isGraphReadId(input.immutableMessageId)) return fail();
  const { mailboxId, immutableMessageId, sentDay } = input;
  if (sentDay !== undefined && (typeof sentDay !== 'string' || !/^\d{4}-\d{2}-\d{2}$/u.test(sentDay)
    || !Number.isFinite(Date.parse(sentDay)) || new Date(sentDay).toISOString().slice(0, 10) !== sentDay)) return fail();
  return Object.freeze({ mailboxId, immutableMessageId, ...(sentDay === undefined ? {} : { sentDay }) });
}

function stableUuid(value) {
  const hex = createHash('sha256').update(value).digest('hex').slice(0, 32).split('');
  hex[12] = '4'; hex[16] = ['8', '9', 'a', 'b'][Number.parseInt(hex[16], 16) % 4];
  return `${hex.slice(0, 8).join('')}-${hex.slice(8, 12).join('')}-${hex.slice(12, 16).join('')}-${hex.slice(16, 20).join('')}-${hex.slice(20).join('')}`;
}

export function intakeSourceOperationId(sourceExternalId, sourceVersion) {
  return stableUuid(`command-center:intake-source:email:${sourceExternalId}:${sourceVersion}`);
}

export function emailReaderLocatorOperationPrefix(sourceExternalId, sourceVersion) {
  return `email-reader.locator.v1:${createHash('sha256').update(JSON.stringify([sourceExternalId, sourceVersion])).digest('hex')}:`;
}

export function emailReaderLocatorOperationId(locator) {
  return `${emailReaderLocatorOperationPrefix(locator.sourceExternalId, locator.sourceVersion)}${createHash('sha256').update(JSON.stringify(locator)).digest('hex')}`;
}
