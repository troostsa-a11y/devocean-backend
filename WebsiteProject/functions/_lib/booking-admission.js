// Best-effort per-isolate guard. The backend independently limits each network
// across edge locations. Never use visitor-supplied forwarding headers here.
const clients = new Map();
let reset = 0;
export function edgeLimit(request, route, max) {
  const now = Date.now();
  if (reset <= now) { clients.clear(); reset = now + 60_000; }
  const ip = request.headers.get('CF-Connecting-IP');
  if (ip) {
    const key = `${route}:${ip}`;
    const count = clients.get(key) || 0;
    if (count >= max) return Response.json({ error: 'Too many requests.' }, {
      status: 429, headers: { 'Retry-After': String(Math.ceil((reset - now) / 1000)) },
    });
    if (clients.size < 10000 || count) clients.set(key, count + 1);
  }
}

export function invalidBooking(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
      ['adults', 'children', 'infants', 'nights'].some(k => k in body && !['string', 'number'].includes(typeof body[k])) ||
      (body.guest !== undefined && (!body.guest || typeof body.guest !== 'object' || Array.isArray(body.guest) ||
        Object.values(body.guest).some(v => v !== null && typeof v === 'object')))) {
    return Response.json({ error: 'Invalid booking details.' }, { status: 400 });
  }
}
