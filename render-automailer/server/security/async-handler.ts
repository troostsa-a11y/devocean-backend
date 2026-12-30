import type { RequestHandler } from 'express';

// Express 4 catches synchronous throws but ignores returned promises. Keep
// capacity until the handler settles, even if the browser disconnects early.
export function asyncHandler(handler: RequestHandler, capacity = Infinity): RequestHandler {
  let active = 0;
  const clients = new Map<string, number>();
  return (req, res, next) => {
    const client = res.locals.publicClient as string | undefined;
    const count = client ? clients.get(client) ?? 0 : 0;
    if (client && client !== 'unknown' && count >= Math.max(2, Math.floor(capacity / 4))) {
      res.set('Retry-After', '2').status(429).json({ error: 'Please retry shortly.' });
      return;
    }
    if (active >= capacity) {
      res.set('Retry-After', '2').status(503).json({ error: 'Service busy. Please retry shortly.' });
      return;
    }
    active++;
    if (client) clients.set(client, count + 1);
    Promise.resolve().then(() => handler(req, res, next)).finally(() => {
      active--;
      if (!client) return;
      const remaining = clients.get(client)! - 1;
      if (remaining) clients.set(client, remaining);
      else clients.delete(client);
    }).catch(next);
  };
}
