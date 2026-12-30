import { edgeLimit } from '../../_lib/booking-admission.js';
/**
 * Cloudflare Pages Function — GET /api/booking/calendar?startDate&endDate
 *
 * Proxies a per-date price-calendar request to the automailer's native booking
 * API, attaching the scoped service key (held only on the server) and the
 * visitor's country (for parity with the rest of the pipeline). The automailer
 * derives the per-date prices live from Beds24; the browser only ever receives
 * the resulting price map (used to colour the date picker by rate tier).
 *
 * Required Cloudflare Pages environment variables:
 *   AUTOMAILER_URL — Render service URL, e.g. "https://your-app.onrender.com"
 *   AUTOMAILER_SERVICE_KEY  — Same key used by the automailer's requireServiceKey middleware
 */

export async function onRequestGet(context) {
  const { request, env } = context;
  const denied = edgeLimit(request, 'booking/calendar', 20);
  if (denied) return denied;
  const automailerUrl = env.AUTOMAILER_URL;
  const serviceKey = env.AUTOMAILER_SERVICE_KEY;

  if (!automailerUrl || !serviceKey) {
    return json({ error: 'Booking is not available right now.' }, 503);
  }


  const search = new URL(request.url).search; // includes leading "?" (or empty)

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 25000);
  try {
    const upstream = await fetch(`${automailerUrl}/api/booking/calendar${search}`, {
      method: 'GET',
      headers: {
        'x-admin-key': serviceKey,
        // Set by Cloudflare; a caller-supplied copy of this header is never relayed.
        'x-booking-client-ip': request.headers.get('CF-Connecting-IP') || 'unknown',
        'cf-ipcountry': request.headers.get('cf-ipcountry') || '',
      },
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
    return json({ error: 'Could not load the rate calendar.' }, 502);
  }
}

function json(obj, status) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}
