// Match the backend's IPv6 /64 and IPv4-mapped address handling.
function networkKey(ip) {
  if (!ip.includes(':')) return ip;
  const canonical = new URL(`http://[${ip.split('%')[0]}]/`).hostname.slice(1, -1);
  const [left, right] = canonical.split('::');
  const prefix = left ? left.split(':') : [];
  const suffix = right ? right.split(':') : [];
  const words = [...prefix, ...Array(8 - prefix.length - suffix.length).fill('0'), ...suffix];
  if (words.slice(0, 6).join(':') === '0:0:0:0:0:ffff') {
    return words.slice(6).flatMap(word => [parseInt(word, 16) >> 8, parseInt(word, 16) & 255]).join('.');
  }
  return words.slice(0, 4).join(':') + '::/64';
}

// Cheap per-isolate burst guard. The backend also enforces durable limits
// across isolates. Evict old entries rather than blocking new addresses.
const loginBursts = new Map();
function allowLogin(ip) {
  const now = Date.now();
  let burst = loginBursts.get(ip);
  if (!burst || burst.until <= now) {
    loginBursts.delete(ip);
    if (loginBursts.size >= 4096) loginBursts.delete(loginBursts.keys().next().value);
    burst = { count: 0, until: now + 60_000 };
    loginBursts.set(ip, burst);
  }
  return ++burst.count <= 12;
}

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

  if (method === 'POST' && /^\/api\/admin\/session\/login\/?$/i.test(url.pathname)) {
    if (!clientIp) return json({ error: 'Could not determine client address.' }, 503);
    let network;
    try { network = networkKey(clientIp); }
    catch { return json({ error: 'Invalid client address.' }, 503); }
    if (!allowLogin(network)) {
      const response = json({ error: 'Too many attempts. Please try again in a minute.' }, 429);
      response.headers.set('Retry-After', '60');
      return response;
    }
  }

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
