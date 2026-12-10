import { createHash } from 'node:crypto';
import { maxSavingsComparisonBytes, parseSavingsComparisons } from '../native-ui/savings-comparison.mjs';
import { sourceError } from '../sources/errors.mjs';
import { retailerObservationToolName } from './retailer-capture.mjs';
const sha256 = { type: 'string', pattern: '^[a-f0-9]{64}$' };
const nullable = type => ({ type: [type, 'null'] });
const object = properties => ({ type: 'object', additionalProperties: false, properties, required: Object.keys(properties) });
const string = { type: 'string', minLength: 1, maxLength: 300 };
const observationProperties = {
  productId: string, unit: { enum: ['ml', 'g', 'each'] }, size: { type: 'integer', minimum: 1 },
  count: { type: 'integer', minimum: 1 }, listingUrl: { type: 'string', maxLength: 2048 },
  area: string, store: string, channel: { enum: ['in-store', 'pickup', 'delivery'] },
  observedAt: string, evidence: string, evidenceSha256: sha256, expiresOn: nullable('string'),
  available: nullable('boolean'), cents: nullable('integer'), deliveryFeeCents: nullable('integer'),
  multibuy: { anyOf: [{ type: 'null' }, object({
    packCount: { type: 'integer', minimum: 2 }, totalCents: { type: 'integer', minimum: 0 }, maxBundles: nullable('integer')
  })] }
};
const preparationFields = {
  watchedText: { type: 'string', maxLength: maxSavingsComparisonBytes },
  watchedSha256: sha256, timeZone: string, observation: object(observationProperties)
};
const parameters = {
  type: 'object', additionalProperties: false, required: [],
  properties: { ...preparationFields, action: { enum: ['collection-scope', 'begin-capture', 'capture-status'] }, nodeId: string, captureRef: sha256 }
};
const digest = text => createHash('sha256').update(text).digest('hex');
const sameLabel = (actual, expected) => typeof actual === 'string' && actual.trim().toLowerCase() === expected?.toLowerCase();

function localDay(date, timeZone) {
  const parts = new Intl.DateTimeFormat('en-AU', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(date);
  const fields = Object.fromEntries(parts.map(part => [part.type, part.value]));
  return `${fields.year}-${fields.month}-${fields.day}`;
}

function prepare({ watchedText, watchedSha256, timeZone, observation }, now, capture) {
  if (typeof watchedText !== 'string' || Buffer.byteLength(watchedText) > maxSavingsComparisonBytes || digest(watchedText) !== watchedSha256) {
    throw sourceError('conflict', 'The supplied comparison does not match the watched attachment digest.');
  }
  if (typeof timeZone !== 'string' || !timeZone || !observation ||
      Object.keys(observationProperties).some(key => !Object.hasOwn(observation, key)) ||
      typeof observation.evidence !== 'string' || !observation.evidence.trim() || observation.evidence.length > 300 ||
      typeof observation.evidenceSha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(observation.evidenceSha256)) {
    throw sourceError('invalid-request', 'Supply the exact observation, evidence digest and shopping timezone.');
  }
  const observed = new Date(observation.observedAt);
  if (!Number.isFinite(observed.getTime()) || observed.toISOString() !== observation.observedAt) {
    throw sourceError('invalid-request', 'Supply an exact UTC observation time in ISO format.');
  }
  const checkedOn = localDay(observed, timeZone);
  if (observed > now || checkedOn !== localDay(now, timeZone)) return { outcome: 'observation-outside-current-day', checkedOn };

  const watched = parseSavingsComparisons(watchedText);
  const listingUrl = new URL(observation.listingUrl).href;
  const matches = watched.products.flatMap((product, productIndex) => {
    if (!product.market?.store || product.market.channel !== observation.channel ||
        !sameLabel(observation.area, product.market.area) || !sameLabel(observation.store, product.market.store)) return [];
    const isPack = candidate => ['productId', 'unit', 'size', 'count'].every(key => candidate[key] === observation[key]);
    if (!isPack(product)) return [];
    return product.offers.flatMap((offer, offerIndex) => offer.listingUrl === listingUrl && isPack(offer) &&
      offer.market?.channel === observation.channel && sameLabel(offer.market.area, product.market.area) &&
      sameLabel(offer.market.store, product.market.store) ? [{ productIndex, offerIndex, offer }] : []);
  });
  if (matches.length !== 1) return { outcome: 'watch-scope-unverified', checkedOn };

  const { productIndex, offerIndex, offer } = matches[0];
  if (checkedOn < offer.checkedOn || watched.refresh?.observedOn > checkedOn) return { outcome: 'observation-older-than-watch', checkedOn };
  const updated = JSON.parse(watchedText);
  const target = updated.products[productIndex].offers[offerIndex];
  if (target.evidenceSha256 === observation.evidenceSha256) return { outcome: 'observation-already-recorded', checkedOn };
  if (Date.parse(target.observedAt) >= observed.getTime()) return { outcome: 'observation-older-than-watch', checkedOn };
  const { observedAt, evidence, evidenceSha256, expiresOn, available, cents, deliveryFeeCents, multibuy } = observation;
  if (expiresOn !== null && expiresOn < checkedOn) return { outcome: 'observation-expired', checkedOn };
  Object.assign(target, { checkedOn, observedAt, evidence, evidenceSha256, expiresOn, available, cents, deliveryFeeCents, multibuy });
  if (capture) target.capture = capture;
  else delete target.capture;
  updated.refresh = { replacesSha256: watchedSha256, observedOn: checkedOn };
  const candidateText = JSON.stringify(updated);
  parseSavingsComparisons(candidateText);
  if (available === null) return { outcome: 'price-or-stock-unverified', checkedOn, available, cents };
  if (Buffer.byteLength(candidateText) > maxSavingsComparisonBytes) throw sourceError('invalid-request', 'The update exceeds the Savings Review attachment limit.');
  const candidateSha256 = digest(candidateText);
  return { outcome: 'candidate', checkedOn, candidateText, sha256: candidateSha256,
    filename: `Retailer observation ${checkedOn} ${candidateSha256.slice(0, 12)}.${watchedSha256}.savings-refresh.json` };
}

export function retailerObservationToolFactory({ now = () => new Date(), capture } = {}) {
  return context => ({
    name: retailerObservationToolName,
    description: 'Prepare a Savings Review comparison from retained retailer evidence and the exact watched JSON. In a scheduled run, call collection-scope to load the approved listing, node and watched digest. Use begin-capture with that node and digest, then list Edge windows and capture the exact window using Computer Use. Use capture-status and supply its captureRef and observation time when preparing the candidate. Returns candidate bytes for review.',
    parameters,
    async execute(toolCallId, input) {
      let result;
      try {
        if ((input.action === 'begin-capture' && Object.keys(input).length !== 3) ||
            (['collection-scope', 'capture-status'].includes(input.action) && Object.keys(input).length !== 1)) {
          throw sourceError('invalid-request', 'Supply only the inputs for the requested capture action.');
        }
        if (input.action !== undefined || input.captureRef !== undefined ||
            capture?.isArmed(context) || capture?.needsCapture?.(context)) {
          if (!capture) throw sourceError('capability-unavailable', 'Native retailer capture is unavailable.');
          if (input.action === 'collection-scope') result = await capture.scope(context, toolCallId);
          else if (input.action === 'begin-capture') result = await capture.begin(context, toolCallId, input);
          else {
            const { outcome, collection, ...receipt } = await capture.receipt(context, toolCallId);
            if (input.action === 'capture-status' || outcome !== 'capture-observed') result = { outcome, ...receipt };
            else {
              if (input.captureRef !== receipt.captureRef || input.watchedSha256 !== receipt.watchedSha256 ||
                  input.observation?.observedAt !== receipt.observedAt) {
                throw sourceError('conflict', 'Use the current capture for this exact watched comparison.');
              }
              if (collection && (input.timeZone !== collection.timeZone ||
                  ['productId', 'unit', 'size', 'count', 'listingUrl', 'area', 'store', 'channel']
                    .some(key => input.observation[key] !== collection[key]))) {
                throw sourceError('conflict', 'The observation differs from the approved retailer listing, shopping scope or time zone.');
              }
              result = prepare(input, now(), receipt);
            }
          }
        } else {
          result = prepare(input, now());
        }
      }
      catch (error) {
        if (typeof error.code === 'string' && ['conflict', 'invalid-request', 'capability-unavailable', 'unauthenticated'].includes(error.code)) throw error;
        throw sourceError('invalid-request', 'The comparison, timezone or retailer observation is invalid.');
      }
      return { content: [{ type: 'text', text: JSON.stringify(result) }], details: result };
    }
  });
}
