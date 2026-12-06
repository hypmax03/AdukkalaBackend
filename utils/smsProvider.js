/**
 * SMS provider abstraction for Phone + OTP authentication.
 * Supports Twilio REST API or generic webhook providers via environment variables.
 * Never logs or exposes OTP codes in API responses.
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

export function getSmsProviderType() {
  const explicit = String(process.env.SMS_PROVIDER || '').trim().toLowerCase();
  if (explicit) return explicit;
  if (process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN && process.env.TWILIO_FROM_NUMBER) {
    return 'twilio';
  }
  if (process.env.SMS_WEBHOOK_URL) {
    return 'webhook';
  }
  return 'none';
}

export function isSmsProviderConfigured() {
  const provider = getSmsProviderType();
  if (provider === 'twilio') {
    return Boolean(
      process.env.TWILIO_ACCOUNT_SID?.trim() &&
        process.env.TWILIO_AUTH_TOKEN?.trim() &&
        process.env.TWILIO_FROM_NUMBER?.trim()
    );
  }
  if (provider === 'webhook') {
    return Boolean(process.env.SMS_WEBHOOK_URL?.trim());
  }
  return false;
}

export async function sendOtpSms({ to, otp }) {
  const provider = getSmsProviderType();
  const message = `Your ADUKKALA verification code is ${otp}. Valid for 5 minutes. Do not share this code.`;

  if (provider === 'twilio') {
    const sid = String(process.env.TWILIO_ACCOUNT_SID || '').trim();
    const token = String(process.env.TWILIO_AUTH_TOKEN || '').trim();
    const from = String(process.env.TWILIO_FROM_NUMBER || '').trim();
    if (!sid || !token || !from) {
      const err = new Error('Twilio SMS credentials are incomplete.');
      err.status = 503;
      throw err;
    }

    const authHeader = Buffer.from(`${sid}:${token}`).toString('base64');
    const body = new URLSearchParams({ To: to, From: from, Body: message });
    const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/Messages.json`, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${authHeader}`,
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      body
    });

    if (!res.ok) {
      const payload = await res.json().catch(() => ({}));
      const err = new Error(payload?.message || 'SMS provider failed to send verification code.');
      err.status = 502;
      throw err;
    }
    return { delivered: true, provider: 'twilio' };
  }

  if (provider === 'webhook') {
    const webhookUrl = String(process.env.SMS_WEBHOOK_URL || '').trim();
    const apiKey = String(process.env.SMS_WEBHOOK_API_KEY || '').trim();
    if (!webhookUrl) {
      const err = new Error('SMS webhook URL is not configured.');
      err.status = 503;
      throw err;
    }
    const headers = { 'Content-Type': 'application/json' };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

    const res = await fetch(webhookUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({ to, message, otp })
    });
    if (!res.ok) {
      const err = new Error('Configured SMS gateway rejected OTP delivery.');
      err.status = 502;
      throw err;
    }
    return { delivered: true, provider: 'webhook' };
  }

  const err = new Error(
    'SMS OTP delivery is not configured yet. Please configure SMS_PROVIDER (Twilio or webhook) or sign in with password.'
  );
  err.status = 503;
  throw err;
}
