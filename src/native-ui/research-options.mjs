import { parseFinanceDate } from './finance-csv.mjs';
import { sameKnowledgeScope } from './topic-knowledge.mjs';

export const maxResearchOptionsBytes = 8 * 1024 * 1024;

const states = new Set(['verified', 'uncertain', 'incompatible']);
const recordId = /^[a-zA-Z0-9][a-zA-Z0-9_-]{7,95}$/u;
const nonblank = value => typeof value === 'string' && value.trim().length > 0;

function optionalDate(value) {
  if (value == null) return null;
  parseFinanceDate(value);
  return value;
}

function evidenceId(value) {
  if (value == null) return null;
  if (typeof value !== 'string' || !recordId.test(value)) throw new TypeError('Use a Knowledge record ID for linked evidence.');
  return value;
}

function equipmentEvidence(value) {
  if (value == null || typeof value === 'string') return evidenceId(value);
  if (typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== 3 ||
      !nonblank(value.path) || value.path.length > 500 || /[\x00-\x1f\x7f]/u.test(value.path) ||
      typeof value.sha256 !== 'string' || !/^[0-9a-f]{64}$/u.test(value.sha256) ||
      !value.id) throw new TypeError('Use an exact Knowledge attachment for equipment evidence.');
  return { id: evidenceId(value.id), path: value.path, sha256: value.sha256 };
}

export async function verifyEquipmentEvidence(reader, scope, evidence) {
  if (!sameKnowledgeScope(scope, await reader.scope())) throw new Error('The Knowledge store changed.');
  const sources = await reader.attachments(evidence.id, '');
  if (!sameKnowledgeScope(scope, await reader.scope()) ||
      !sources.some(source => source.path === evidence.path && source.sha256 === evidence.sha256)) {
    throw new Error('The recorded evidence version is unavailable.');
  }
  return evidence.id;
}

export function parseResearchOptions(text) {
  const input = JSON.parse(text);
  if (input?.schemaVersion !== 1 || !Array.isArray(input.options) || !input.options.length) {
    throw new TypeError('Choose a version 1 research attachment with at least one option.');
  }
  const unique = new Set();
  const options = input.options.map(option => {
    if (!nonblank(option?.id) || unique.has(option.id) || !nonblank(option.name) || !states.has(option.compatibility) || !nonblank(option.finding)) {
      throw new TypeError('Each option needs a unique ID, name, compatibility and a finding.');
    }
    unique.add(option.id);
    const quote = option.quote;
    if (quote != null && (!nonblank(quote.version) || !Number.isSafeInteger(quote.cents) || quote.cents <= 0 || !quote.checkedOn)) {
      throw new TypeError('A quote needs a version, amount in cents and checked date.');
    }
    const checkedOn = optionalDate(quote?.checkedOn);
    const expiresOn = optionalDate(quote?.expiresOn);
    if (expiresOn && expiresOn < checkedOn) throw new TypeError('A quote expiry must be on or after its checked date.');
    return {
      id: option.id, name: option.name.trim(), compatibility: option.compatibility, finding: option.finding.trim(),
      evidence: evidenceId(option.evidence),
      quote: quote == null ? null : {
        version: quote.version, cents: quote.cents, checkedOn, expiresOn, evidence: evidenceId(quote.evidence),
        deliveryOn: optionalDate(quote.deliveryOn)
      }
    };
  });
  if (input.equipment != null && !Array.isArray(input.equipment)) throw new TypeError('Equipment history must be an array.');
  const equipment = (input.equipment ?? []).map(asset => {
    if (!nonblank(asset?.name)) throw new TypeError('Use a name for each equipment entry.');
    const history = ['purchased', 'delivered', 'installed'].flatMap(type => {
      const event = asset[type];
      if (event == null) return [];
      const date = optionalDate(event.date);
      const evidence = equipmentEvidence(event.evidence);
      if (!date || !evidence) throw new TypeError('Equipment events need their own dates and Knowledge records.');
      return [{ type, date, evidence }];
    });
    const quote = asset.acceptedQuote;
    if (quote != null && (typeof quote !== 'object' || Array.isArray(quote) || Object.keys(quote).length !== 2 ||
        typeof quote.purchaseId !== 'string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u.test(quote.purchaseId) ||
        !nonblank(quote.quoteRevision) || quote.quoteRevision.length > 300)) {
      throw new TypeError('Link a confirmed purchase by its exact identity and quote revision.');
    }
    return { name: asset.name.trim(), history, manual: equipmentEvidence(asset.manual), warranty: equipmentEvidence(asset.warranty),
      ...(quote ? { acceptedQuote: { purchaseId: quote.purchaseId, quoteRevision: quote.quoteRevision } } : {}) };
  });
  return { options, equipment };
}

export function researchQuoteStatus(quote, on) {
  if (!quote) return 'No quote';
  if (quote.checkedOn > on) return 'Quote date is after the review date';
  if (quote.expiresOn && quote.expiresOn < on) return 'Expired quote';
  return quote.expiresOn ? 'Current quote' : 'Expiry unverified';
}

export function compareCurrentResearchQuotes(options, on) {
  return options.filter(option => option.compatibility === 'verified' && researchQuoteStatus(option.quote, on) === 'Current quote')
    .sort((first, second) => first.quote.cents - second.quote.cents);
}
