import crypto from 'node:crypto';

/**
 * Returns trimmed Razorpay API credentials from backend environment variables.
 * Never defaults to hardcoded credentials.
 */
export function getRazorpayCredentials() {
  const keyId = String(process.env.RAZORPAY_KEY_ID || '').trim();
  const keySecret = String(process.env.RAZORPAY_KEY_SECRET || '').trim();
  return { keyId, keySecret };
}

export function isRazorpayConfigured() {
  const { keyId, keySecret } = getRazorpayCredentials();
  return Boolean(keyId && keySecret);
}

/**
 * Creates a Razorpay Order via Razorpay REST API v1 using backend credentials.
 */
export async function createRazorpayOrder({ amountPaise, receipt, notes = {} }) {
  const { keyId, keySecret } = getRazorpayCredentials();
  if (!keyId || !keySecret) {
    const err = new Error('Online payments are currently unavailable. Please pay at the counter.');
    err.status = 503;
    throw err;
  }

  const safeAmount = Math.round(Number(amountPaise));
  if (!Number.isFinite(safeAmount) || safeAmount < 100) {
    const err = new Error('Order amount must be at least ₹1.00 for online payment.');
    err.status = 400;
    throw err;
  }

  const authHeader = Buffer.from(`${keyId}:${keySecret}`).toString('base64');
  const response = await fetch('https://api.razorpay.com/v1/orders', {
    method: 'POST',
    headers: {
      Authorization: `Basic ${authHeader}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      amount: safeAmount,
      currency: 'INR',
      receipt: String(receipt).slice(0, 40),
      payment_capture: 1,
      notes
    })
  });

  const payload = await response.json().catch(() => ({}));
  if (!response.ok || !payload?.id) {
    const err = new Error(
      payload?.error?.description || 'Unable to initialize Razorpay payment gateway.'
    );
    err.status = response.status >= 400 && response.status < 500 ? 400 : 502;
    throw err;
  }

  return {
    razorpayOrderId: payload.id,
    amount: payload.amount,
    currency: payload.currency || 'INR',
    keyId
  };
}

/**
 * Verifies Razorpay checkout signature using HMAC-SHA256 and timing-safe comparison.
 */
export function verifyRazorpaySignature({ razorpayOrderId, razorpayPaymentId, razorpaySignature }) {
  const { keySecret } = getRazorpayCredentials();
  if (!keySecret || !razorpayOrderId || !razorpayPaymentId || !razorpaySignature) {
    return false;
  }

  const expected = crypto
    .createHmac('sha256', keySecret)
    .update(`${razorpayOrderId}|${razorpayPaymentId}`)
    .digest('hex');

  const expectedBuf = Buffer.from(expected, 'utf8');
  const actualBuf = Buffer.from(String(razorpaySignature).trim(), 'utf8');
  if (expectedBuf.length !== actualBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(expectedBuf, actualBuf);
}
