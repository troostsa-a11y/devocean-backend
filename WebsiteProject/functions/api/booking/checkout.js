import { edgeLimit, invalidBooking } from '../../_lib/booking-admission.js';
/**
 * Cloudflare Pages Function — POST /api/booking/checkout
 *
 * Proxies a checkout request to the automailer, which re-prices the stay from a
 * fresh Beds24 quote, creates a pending direct_booking row and a Stripe Checkout
 * session, then returns the hosted checkout URL. The service key never leaves the
 * server side.
 *
 * Required Cloudflare Pages environment variables:
 *   AUTOMAILER_URL — Render service URL
 *   AUTOMAILER_SERVICE_KEY  — Scoped automailer service key
 */

export async function onRequestPost(context) {
  const { request, env } = context;
  const denied = edgeLimit(request, 'booking/checkout', 10);
  if (denied) return denied;
  const automailerUrl = env.AUTOMAILER_URL;
  const serviceKey = env.AUTOMAILER_SERVICE_KEY;

  if (!automailerUrl || !serviceKey) {
    return json({ error: 'Booking is not available right now.' }, 503);
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: 'Invalid JSON' }, 400);
  }
  const invalid = invalidBooking(body);
  if (invalid) return invalid;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 25000);
  try {
    const upstream = await fetch(`${automailerUrl}/api/booking/checkout`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-admin-key': serviceKey,
        // Set by Cloudflare; a caller-supplied copy of this header is never relayed.
        'x-booking-client-ip': request.headers.get('CF-Connecting-IP') || 'unknown',
        'cf-ipcountry': request.headers.get('cf-ipcountry') || '',
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    clearTimeout(timeout);
    const data = await upstream.text();
    return new Response(data || '{}', {
      status: upstream.status,
      headers: { 'Content-Type': 'application/json' },
    });
  } catch {
    clearTimeout(timeout);
    return json({ error: 'Could not start checkout. Please try again.' }, 502);
  }
}

function json(obj, status) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}
