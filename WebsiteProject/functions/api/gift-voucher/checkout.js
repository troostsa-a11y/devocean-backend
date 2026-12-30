import { edgeLimit } from '../../_lib/booking-admission.js';
/**
 * Cloudflare Pages Function — POST /api/gift-voucher/checkout
 * Proxies gift-voucher Stripe Checkout creation to the automailer.
 * Required CF env vars: AUTOMAILER_URL, AUTOMAILER_SERVICE_KEY
 */

export async function onRequestPost(context) {
  const { request, env } = context;
  const denied = edgeLimit(request, 'gift-voucher/checkout', 10);
  if (denied) return denied;
  const automailerUrl = env.AUTOMAILER_URL;
  const serviceKey = env.AUTOMAILER_SERVICE_KEY;

  if (!automailerUrl || !serviceKey) {
    return json({ error: 'Gift vouchers are not available right now.' }, 503);
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: 'Invalid JSON' }, 400);
  }

  try {
    const upstream = await fetch(`${automailerUrl}/api/gift-voucher/checkout`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-admin-key': serviceKey,
        // CF supplies this header. Never forward a caller's x-voucher-client-ip
        // or X-Forwarded-For; the backend trusts this only after service-key auth.
        'x-voucher-client-ip': request.headers.get('CF-Connecting-IP') || 'unknown',
      },
      body: JSON.stringify(body),
    });
    const data = await upstream.text();
    return new Response(data || '{}', {
      status: upstream.status,
      headers: {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
        ...(upstream.headers.has('Retry-After')
          ? { 'Retry-After': upstream.headers.get('Retry-After') } : {}),
      },
    });
  } catch {
    return json({ error: 'Could not start checkout. Please try again.' }, 502);
  }
}

function json(obj, status) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
}
