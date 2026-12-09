export const confirmedAppointmentEvent = 'Confirmed appointment';
export const appointmentIntroduction = 'I am calling on behalf of the person requesting the appointment.';

const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };
const text = value => typeof value === 'string' && value.trim() && value.length <= 300 && !value.includes('\0');
const date = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null;

export function normalizeAppointmentGrant(input) {
  const fields = ['requestId', 'type', 'slotFrom', 'slotTo', 'maxFeeCents', 'disclosures'];
  const slotFrom = date(input?.slotFrom);
  const slotTo = date(input?.slotTo);
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => !fields.includes(key)) ||
      !text(input.requestId) || !text(input.type) || !slotFrom || !slotTo || slotFrom >= slotTo ||
      !Number.isSafeInteger(input.maxFeeCents) || input.maxFeeCents < 0 || !Array.isArray(input.disclosures) ||
      input.disclosures.length > 8 || input.disclosures.some(item => !text(item))) {
    fail('outbound-invalid', 'Choose the exact appointment type, time window, disclosure and maximum fee.');
  }
  const disclosures = input.disclosures.map(item => item.trim());
  if (new Set(disclosures).size !== disclosures.length) fail('outbound-invalid', 'List each permitted disclosure once.');
  return Object.freeze({ requestId: input.requestId.trim(), type: input.type.trim(), slotFrom, slotTo, maxFeeCents: input.maxFeeCents,
    disclosures: Object.freeze(disclosures) });
}

export function checkedAppointmentSlot(grant, proposal) {
  const startsAt = date(proposal?.startsAt);
  const endsAt = date(proposal?.endsAt);
  if (!startsAt || !endsAt || startsAt >= endsAt || startsAt < grant.slotFrom || endsAt > grant.slotTo || proposal.type !== grant.type ||
      proposal.currency !== 'AUD' || !Number.isSafeInteger(proposal.feeCents) || proposal.feeCents < 0 || proposal.feeCents > grant.maxFeeCents ||
      !Array.isArray(proposal.disclosures) || proposal.disclosures.some(item => !grant.disclosures.includes(item))) {
    fail('outbound-appointment-outside-grant', 'The provider offer requires a new appointment decision.');
  }
  return Object.freeze({ type: proposal.type, startsAt, endsAt, feeCents: proposal.feeCents, currency: 'AUD' });
}

export function appointmentReview(response) {
  if (!['voicemail', 'different-slot', 'higher-fee', 'additional-disclosure', 'different-type'].includes(response.reason)) return null;
  const alternate = date(response.alternativeAt);
  const fee = Number.isSafeInteger(response.feeCents) && response.feeCents >= 0 ? response.feeCents : undefined;
  return Object.freeze({ reason: response.reason, ...(alternate ? { alternativeAt: alternate } : {}), ...(fee === undefined ? {} : { feeCents: fee }) });
}
