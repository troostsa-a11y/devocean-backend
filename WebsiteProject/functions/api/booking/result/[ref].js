/**
 * Cloudflare Pages Function — GET /api/booking/result/:ref
 *
 * Returns the status + summary of a direct booking (no secrets) for the
 * confirmation page to poll after Stripe redirects back. Proxies to the
 * automailer with the scoped service key.
 *
 * Required Cloudflare Pages environment variables:
 *   AUTOMAILER_URL — Render service URL
 *   AUTOMAILER_SERVICE_KEY  — Scoped automailer service key
 */

export async function onRequestGet(context) {
  const { params, env, request } = context;
  const automailerUrl = env.AUTOMAILER_URL;
  const serviceKey = env.AUTOMAILER_SERVICE_KEY;

  if (!automailerUrl || !serviceKey) {
    return json({ error: 'Booking is not available right now.' }, 503);
  }

  const ref = params.ref;
  if (typeof ref !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(ref)) {
    return json({ error: 'Invalid booking reference' }, 400);
  }

  try {
    const upstream = await fetch(
      `${automailerUrl}/api/booking/result/${encodeURIComponent(ref)}`,
      {
        method: 'GET',
        headers: { 'x-admin-key': serviceKey, 'x-booking-client-ip': request.headers.get('CF-Connecting-IP') || 'unknown' },
      },
    );
    const data = await upstream.text();
    return new Response(data || '{}', {
      status: upstream.status,
      headers: { 'Content-Type': 'application/json' },
    });
  } catch {
    return json({ error: 'Could not load booking status.' }, 502);
  }
}

function json(obj, status) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}
