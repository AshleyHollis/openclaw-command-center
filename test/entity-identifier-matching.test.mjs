import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { canonicalEntityIdentifier, matchEntityIdentifiers } from '../src/sources/entity-identifier-matching.mjs';

const { cases } = JSON.parse(readFileSync(new URL('./fixtures/entity-identifier-matching.json', import.meta.url)));
const inputFor = name => structuredClone(cases.find(item => item.name === name).input);
const emailCase = 'Verified email assignment with matching issuer scope and role';
const phoneCase = 'Reassigned telephone number resolves to the new holder on the boundary day';

for (const { name, input, expected } of cases) test(name, () => {
  assert.deepEqual(matchEntityIdentifiers(input), expected);
  const reversed = structuredClone(input);
  for (const key of ['candidates', 'identifiers', 'protections', 'confirmations']) reversed[key].reverse();
  assert.deepEqual(matchEntityIdentifiers(reversed), expected);
});

test('canonicalizes domain case while preserving local-part and account identity', () => {
  assert.equal(canonicalEntityIdentifier('email-address', 'Ada+sales@Example.Test'), 'Ada+sales@example.test');
  assert.equal(canonicalEntityIdentifier('email-address', 'ada.sales@Example.Test'), 'ada.sales@example.test');
  for (const invalid of ['Ada <ada@example.test>', ' ada@example.test', 'ad..a@example.test', 'ada@-example.test', 'áda@example.test']) {
    assert.equal(canonicalEntityIdentifier('email-address', invalid), null);
  }
  assert.equal(canonicalEntityIdentifier('phone-number', '+61491570006'), '+61491570006');
  for (const invalid of ['0491570006', '+61 491 570 006', '+061491570006', '+61491570006 x49']) {
    assert.equal(canonicalEntityIdentifier('phone-number', invalid), null);
  }
  assert.equal(canonicalEntityIdentifier('customer-account-reference', '00049-a'), '00049-a');
});

test('scoped explicit contact confirmation does not promote a raw address observation', () => {
  const input = inputFor(emailCase);
  input.candidates[0].identifiers[0].verification = 'explicitly-confirmed-assignment';
  assert.equal(matchEntityIdentifiers(input).status, 'match');
  input.identifiers[0].verification = 'unverified';
  assert.deepEqual(matchEntityIdentifiers(input), { status: 'unmatched' });
});

test('a corrected factual phone is outside identity protections for a verified company assignment', () => {
  const input = inputFor('A shared mailbox can identify its verified company without identifying a person');
  assert.equal(matchEntityIdentifiers(input).entity.kind, 'company');
  input.protections.push({ decisionId: 'fixture-protected-identity', entityId: 'fictional-cedar-company', kind: 'identity-correction' });
  assert.equal(matchEntityIdentifiers(input).reason, 'protected-identity');
  input.protections[0].kind = 'phone-fact-correction';
  assert.throws(() => matchEntityIdentifiers(input), { code: 'invalid-request' });
});

test('an uncertain competing period requires review while an excluded period cannot interfere', () => {
  const input = inputFor(phoneCase);
  const [previous, current] = input.candidates.map(candidate => candidate.identifiers[0]);
  previous.from = null;
  assert.equal(matchEntityIdentifiers(input).entity.entityId, 'fictional-ada-unrelated');
  previous.until = null;
  assert.equal(matchEntityIdentifiers(input).reason, 'unknown-applicability');
  current.from = '2026-09-01';
  previous.until = '2026-07-01';
  input.occurredOn = null;
  assert.deepEqual(matchEntityIdentifiers(input), { status: 'review-needed', reason: 'unknown-applicability', entities: [input.candidates[1].entity] });
});

test('the outgoing recipient and the incoming sender are distinct roles', () => {
  const input = inputFor(phoneCase);
  input.role = 'recipient';
  input.identifiers[0].role = 'recipient';
  assert.deepEqual(matchEntityIdentifiers(input), { status: 'unmatched' });
  input.candidates[1].identifiers[0].role = 'recipient';
  assert.equal(matchEntityIdentifiers(input).entity.entityId, 'fictional-ada-unrelated');
});

test('stale exact confirmations and malformed owner evidence fail closed', () => {
  const input = inputFor('Exact confirmed sender selects the intended person');
  input.candidates[0].entity.revision++;
  assert.throws(() => matchEntityIdentifiers(input), { code: 'conflict' });
  input.confirmations = [];
  input.occurredOn = '2026-02-30';
  assert.throws(() => matchEntityIdentifiers(input), { code: 'invalid-request' });
  input.occurredOn = null;
  input.candidates.push(input.candidates[0]);
  assert.throws(() => matchEntityIdentifiers(input), { code: 'invalid-request' });
  input.candidates.pop();
  input.identifiers = new Array(17);
  assert.throws(() => matchEntityIdentifiers(input), { code: 'invalid-request' });
});
