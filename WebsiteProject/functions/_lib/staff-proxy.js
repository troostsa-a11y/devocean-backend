/**
 * Same-origin gateway for the staff admin page.
 *
 * Keeping the browser on this origin lets the automailer's session cookie be
 * HttpOnly and SameSite=Strict, so no staff credential is readable by scripts.
 * The service key only identifies this proxy; the automailer still requires an
 * individual staff session for every admin action.
 */
export async function proxyStaffRequest({ method, url, headers, body, clientIp, env }) {
  if (!env.AUTOMAILER_URL || !env.AUTOMAILER_SERVICE_KEY) {
    return json({ error: 'The admin connection is not configured: AUTOMAILER_URL or AUTOMAILER_SERVICE_KEY is missing.' }, 503);
  }
  if (method !== 'GET' && method !== 'POST') return json({ error: 'Method not allowed' }, 405);
  // Defence in depth beside SameSite=Strict: only this site may change data.
  if (method === 'POST' && headers.get('origin') !== url.origin) {
    return json({ error: 'Request origin not allowed' }, 403);
  }
  if (!url.pathname.startsWith('/api/admin/')) return json({ error: 'Not found' }, 404);

  const outgoing = {
    'x-admin-key': env.AUTOMAILER_SERVICE_KEY,
    // Only the platform's address; never a caller-provided forwarding header.
    'x-staff-client-ip': clientIp || 'unknown',
  };
  for (const name of ['content-type', 'cookie']) {
    if (headers.get(name)) outgoing[name] = headers.get(name);
  }
  let upstream;
  try {
    upstream = await fetch(`${env.AUTOMAILER_URL.replace(/\/+$/, '')}${url.pathname}${url.search}`, {
      method,
      headers: outgoing,
      ...(method === 'POST' ? { body } : {}),
      redirect: 'manual',
      signal: AbortSignal.timeout(60_000),
    });
  } catch {
    return json({ error: 'Could not reach the booking service. Please try again.' }, 502);
  }
  const response = new Headers({ 'Cache-Control': 'no-store' });
  for (const name of ['content-type', 'content-disposition', 'retry-after', 'set-cookie']) {
    if (upstream.headers.has(name)) response.set(name, upstream.headers.get(name));
  }
  return new Response(upstream.body, { status: upstream.status, headers: response });
}

function json(value, status) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
}
