/**
 * Normalizes Indian 10-digit mobile numbers and E.164 phone numbers cleanly.
 */
export function normalizePhoneNumber(raw) {
  if (typeof raw !== 'string' && typeof raw !== 'number') return '';
  const cleaned = String(raw).trim().replace(/[\s()-]/g, '');
  if (!cleaned) return '';

  // 10-digit Indian mobile number -> +91XXXXXXXXXX
  if (/^[6-9]\d{9}$/.test(cleaned)) {
    return `+91${cleaned}`;
  }
  // 0 followed by 10-digit Indian number -> +91XXXXXXXXXX
  if (/^0[6-9]\d{9}$/.test(cleaned)) {
    return `+91${cleaned.slice(1)}`;
  }
  // Standard E.164 (+ followed by 8..15 digits)
  if (/^\+[1-9]\d{7,14}$/.test(cleaned)) {
    return cleaned;
  }
  return '';
}
