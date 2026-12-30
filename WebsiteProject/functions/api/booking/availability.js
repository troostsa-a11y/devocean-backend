import { edgeLimit, invalidBooking } from '../../_lib/booking-admission.js';
/**
 * Cloudflare Pages Function — POST /api/booking/availability
 *
 * Proxies an availability + pricing request to the automailer's native booking
 * API, attaching the scoped service key (held only on the server) and the
 * visitor's country (for parity with the rest of the pipeline). Prices and
 * availability are always computed server-side by the automailer from a fresh
 * Beds24 quote — never trusted from the browser.
 *
 * Required Cloudflare Pages environment variables:
 *   AUTOMAILER_URL — Render service URL, e.g. "https://your-app.onrender.com"
 *   AUTOMAILER_SERVICE_KEY  — Same key used by the automailer's requireServiceKey middleware
 */

export async function onRequestPost(context) {
  const { request, env } = context;
  const denied = edgeLimit(request, 'booking/availability', 30);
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

  // 25 s timeout — CF Pages Functions have a 30 s wall-clock limit.
  // Without this, a slow Beds24 response kills the Worker before the catch
  // block runs, dropping the connection entirely and producing a browser-side
  // "Load failed" / "Failed to fetch" instead of a readable error message.
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 25000);
  try {
    const upstream = await fetch(`${automailerUrl}/api/booking/availability`, {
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
    return json({ error: 'Could not load availability. Please try again.' }, 502);
  }
}

function json(obj, status) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}
