import { parseFinanceDate } from './finance-csv.mjs';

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
      const evidence = evidenceId(event.evidence);
      if (!date || !evidence) throw new TypeError('Equipment events need their own dates and Knowledge records.');
      return [{ type, date, evidence }];
    });
    return { name: asset.name.trim(), history, manual: evidenceId(asset.manual), warranty: evidenceId(asset.warranty) };
  });
  return { options, equipment };
}

export function researchQuoteStatus(quote, on) {
  if (!quote) return 'No quote';
  if (quote.checkedOn > on) return 'Quote date is after the review date';
  if (quote.expiresOn && quote.expiresOn < on) return 'Expired quote';
  return quote.expiresOn ? 'Current quote' : 'Expiry unverified';
}
