import { edgeLimit } from '../_lib/booking-admission.js';
/**
 * Cloudflare Pages Function — POST /api/track-session
 *
 * Captures the visitor's GA4 client_id (extracted from the _ga cookie on the
 * frontend) the moment they click "Book Now" and forwards it to the automailer
 * Express API for PostgreSQL storage.  The automailer later uses this record
 * to attribute confirmed Beds24 bookings back to the original browser session
 * via GA4 Measurement Protocol.
 *
 * Required Cloudflare Pages environment variables:
 *   AUTOMAILER_URL   — Render service URL, e.g. "https://your-app.onrender.com"
 *   AUTOMAILER_SERVICE_KEY    — Same key used by the automailer's requireServiceKey middleware
 */

const optional = (value, pattern) =>
  value == null || (typeof value === 'string' && pattern.test(value));

export async function onRequestPost(context) {
  const { request, env } = context;
  const denied = edgeLimit(request, 'track-session', 20);
  if (denied) return denied;

  const automailerUrl = env.AUTOMAILER_URL;
  const serviceKey      = env.AUTOMAILER_SERVICE_KEY;

  if (!automailerUrl || !serviceKey) {
    return new Response(JSON.stringify({ error: 'Automailer not configured' }), {
      status: 503,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return new Response(JSON.stringify({ error: 'Invalid JSON' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  const { cid, lang, currency } = body || {};
  if (typeof cid !== 'string' || !/^[A-Za-z0-9._-]{1,64}$/.test(cid)) {
    return new Response(JSON.stringify({ error: 'Missing or invalid cid' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  if (!optional(lang, /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8}){0,3}$/) || !optional(currency, /^[A-Z]{3}$/)) {
    return new Response(JSON.stringify({ error: 'Invalid session details' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  // Country comes only from Cloudflare, never the body. XX (unknown) and T1 (Tor)
  // are not countries.
  const edgeCountry = request.headers.get('cf-ipcountry') || '';
  const country = /^[A-Z]{2}$/.test(edgeCountry) && edgeCountry !== 'XX' ? edgeCountry : null;

  try {
    const upstream = await fetch(`${automailerUrl}/api/track-session`, {
      method:  'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-admin-key':  serviceKey,
        'x-booking-client-ip': request.headers.get('CF-Connecting-IP') || 'unknown',
      },
      body: JSON.stringify({ cid, lang, currency, country }),
    });

    const data = await upstream.json();
    return new Response(JSON.stringify(data), {
      status: upstream.status,
      headers: { 'Content-Type': 'application/json' },
    });
  } catch (err) {
    return new Response(JSON.stringify({ ok: false }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' },
    });
  }
}
