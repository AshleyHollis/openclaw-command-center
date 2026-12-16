export const channels = ['messenger', 'sms', 'mms', 'rcs', 'email', 'other'];

export function validateSelection(channel, title, sourceUrl, body = '') {
  if (!channels.includes(channel) || typeof title !== 'string' || !title.trim() || title.length > 300 ||
      /[\r\n]/u.test(title) || body.length > 16000) throw new Error('Choose a source and a short title. Select at most 16,000 characters.');
  if (sourceUrl !== undefined) validateSourceLink(sourceUrl);
  if ([body, title].some(containsCredential))
    throw new Error('Leave out passwords and verification codes.');
}

export function validateSourceLink(sourceUrl) {
  if (typeof sourceUrl !== 'string' || sourceUrl.length > 700 || !/^https:\/\/[^/?#@]+(?:[/?#].*)?$/iu.test(sourceUrl) ||
      /[\s\\\p{Cc}]|%(?![\da-f]{2})/iu.test(sourceUrl) ||
      !URL.canParse(sourceUrl) || new URL(sourceUrl).username || new URL(sourceUrl).password)
    throw new Error('Use an HTTPS source link without credentials or leave it blank.');
  if (containsCredential(sourceUrl)) throw new Error('Leave out passwords and verification codes.');
}

export function containsCredential(value) {
  const text = value.normalize('NFKC').replace(/\p{Cf}/gu, '').replace(/%([a-f0-9]{2})/giu, (_, byte) => String.fromCharCode(parseInt(byte, 16)));
  return /\b(?:otp|one[- ]?time (?:code|password|pin)|(?:verification|security|login|authentication|sign[- ]?in) code|passcode|password|2fa|mfa)\b|^\s*\d{4,8}\s*$|[?&#;](?:[a-z_-]*token|code|key|api[_-]?key|secret|sig|signature|auth|password|session|jwt)=/imu.test(text)
    || /\b(?:\d[ -]?){4,8}\b/u.test(text) && /\b(?:code|pin|sign[- ]?in|log[- ]?in|verify|verification|authenticate|do not share|never share)\b/iu.test(text);
}
