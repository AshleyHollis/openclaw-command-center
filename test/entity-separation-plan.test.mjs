import assert from 'node:assert/strict';
import test from 'node:test';
import { planEntitySeparation } from '../src/sources/entity-separation-plan.mjs';

const survivorId = 'fictional-sam-workshop';
const absorbedId = 'fictional-sam-volunteer';
const members = [absorbedId, survivorId];
const evidence = (kind, entityId, witnessId) => ({ kind, entityId, witnessId });
const item = (kind, role, id, revision, witnesses = []) => ({ target: { kind, id, role, revision }, witnesses });

test('guided separation restores proven roles and exact claims while leaving later ambiguous material unresolved', () => {
  const historicalEmail = item('source-role', 'sender', 'fictional-mail-one', 2,
    [evidence('prior-association', absorbedId, 'fictional-old-sender')]);
  const currentEmail = item('source-role', 'sender', 'fictional-mail-two', 1,
    [evidence('verified-attribution', survivorId, 'fictional-sender-witness')]);
  const laterCorrection = item('source-role', 'recipient', 'fictional-sms', 3, [
    evidence('prior-association', survivorId, 'fictional-previous-recipient'),
    evidence('protected-correction', absorbedId, 'fictional-saved-recipient-correction')
  ]);
  const ambiguousAppointment = item('source-role', 'referenced-subject', 'fictional-appointment', 1);
  const ambiguousPreference = item('claim', 'preference', 'fictional-merged-preference', 2);
  const documentClaimOne = item('claim', 'assertion', 'fictional-document-claim-one', 1,
    [evidence('verified-attribution', survivorId, 'fictional-document-line-8')]);
  const documentClaimTwo = item('claim', 'assertion', 'fictional-document-claim-two', 3,
    [evidence('verified-attribution', absorbedId, 'fictional-document-line-14')]);
  const items = [historicalEmail, currentEmail, laterCorrection, ambiguousAppointment, ambiguousPreference, documentClaimOne, documentClaimTwo];
  const rows = planEntitySeparation({ survivorId, absorbedId, items });
  const byId = new Map(rows.map(row => [row.target.id, row]));
  assert.equal(byId.get('fictional-mail-one').entityId, absorbedId);
  assert.equal(byId.get('fictional-mail-two').entityId, survivorId);
  assert.deepEqual(byId.get('fictional-sms'), { target: laterCorrection.target,
    status: 'allocated', entityId: absorbedId, witnessIds: ['fictional-saved-recipient-correction'] });
  for (const uncertain of [ambiguousAppointment, ambiguousPreference]) {
    assert.deepEqual(byId.get(uncertain.target.id), { target: uncertain.target, status: 'unresolved',
      reason: 'missing-identity-evidence', candidateEntityIds: members, witnessIds: [] });
  }
  assert.equal(byId.get(documentClaimOne.target.id).entityId, survivorId);
  assert.equal(byId.get(documentClaimTwo.target.id).entityId, absorbedId);
  assert.deepEqual(planEntitySeparation({ survivorId, absorbedId, items: [...items].reverse() }), rows);
});

test('competing evidence and protected identity decisions cannot force an allocation', () => {
  const contact = item('contact-assignment', 'recipient', 'fictional-recipient-number', 4, [
    evidence('prior-association', absorbedId, 'fictional-assignment-revision'),
    evidence('verified-attribution', survivorId, 'fictional-later-holder')
  ]);
  const affiliation = item('affiliation', 'person', 'fictional-affiliation', 3, [
    evidence('protected-correction', survivorId, 'fictional-affiliation-correction'),
    evidence('keep-separate', survivorId, 'fictional-do-not-attribute')
  ]);
  const decisions = planEntitySeparation({ survivorId, absorbedId, items: [affiliation, contact] });
  assert.deepEqual(decisions.map(({ status, reason, candidateEntityIds }) => ({ status, reason, candidateEntityIds })), [
    { status: 'unresolved', reason: 'protected-identity', candidateEntityIds: [absorbedId] },
    { status: 'unresolved', reason: 'ambiguous-identity-evidence', candidateEntityIds: members }
  ]);
});

test('one original can carry two exact roles, while duplicate slots or foreign witnesses fail closed', () => {
  const first = item('source-role', 'recipient', 'fictional-thread-message', 1,
    [evidence('verified-attribution', survivorId, 'fictional-recipient-witness')]);
  const second = item('source-role', 'sender', 'fictional-thread-message', 2,
    [evidence('verified-attribution', absorbedId, 'fictional-sender-witness')]);
  const rows = planEntitySeparation({ survivorId, absorbedId, items: [first, second] });
  assert.deepEqual(rows.map(row => row.entityId), [survivorId, absorbedId]);
  for (const items of [
    [first, { ...first, target: { ...first.target, revision: 2 } }],
    [{ ...second, witnesses: [evidence('protected-correction', 'otherwise-unknown-entity', 'fictional-foreign-witness')] }],
    [{ ...first, target: { ...first.target, role: 'paid' } }],
    [undefined],
    new Array(101)
  ]) {
    assert.throws(() => planEntitySeparation({ survivorId, absorbedId, items }), { code: 'invalid-request' });
  }
});
