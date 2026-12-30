import { edgeLimit, invalidBooking } from '../../_lib/booking-admission.js';
/**
 * Cloudflare Pages Function — POST /api/booking/nearest-available
 *
 * Proxies a nearest-available-date search to the automailer, which fans out
 * parallel Beds24 calls to find the earliest bookable window for a specific
 * room that is sold-out for the guest's originally requested dates.
 *
 * Required Cloudflare Pages environment variables:
 *   AUTOMAILER_URL — Render service URL, e.g. "https://your-app.onrender.com"
 *   AUTOMAILER_SERVICE_KEY  — Same key used by the automailer's requireServiceKey middleware
 */

export async function onRequestPost(context) {
  const { request, env } = context;
  const denied = edgeLimit(request, 'booking/nearest-available', 6);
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
    const upstream = await fetch(`${automailerUrl}/api/booking/nearest-available`, {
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
    return json({ error: 'Could not search for availability. Please try again.' }, 502);
  }
}

function json(obj, status) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}
