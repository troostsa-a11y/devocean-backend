import { isIP } from 'node:net';
import type { Request, RequestHandler } from 'express';

export const BOOKING_CLIENT_HEADER = 'x-booking-client-ip';
export const VOUCHER_CLIENT_HEADER = 'x-voucher-client-ip';

interface LimitOptions {
  perClient: number;
  global: number;
  windowMs?: number;
}

/**
 * Per-client and service-wide request budget for one fixed window. Returns the
 * seconds to wait, or 0 when admitted. Only admitted requests create entries and
 * the whole map is cleared each window, so it never holds more than `global` keys.
 * Counters are per process and reset on restart.
 */
export function createPublicLimiter({ perClient, global, windowMs = 60_000 }: LimitOptions, now = Date.now) {
  const clients = new Map<string, number>();
  let total = 0;
  let until = 0;
  return (client: string): number => {
    const time = now();
    if (time >= until) {
      clients.clear();
      total = 0;
      until = time + windowMs;
    }
    const count = clients.get(client) || 0;
    if (total >= global || count >= perClient) return Math.ceil((until - time) / 1000);
    total++;
    clients.set(client, count + 1);
    return 0;
  };
}

/**
 * Use only after requireServiceKey: our own proxies overwrite this header with
 * the address their edge saw. Forwarding headers are caller-controlled and are
 * never consulted; requests without a valid identity share one bucket.
 */
export function trustedClient(req: Request, header: string): string {
  const value = req.get(header) || '';
  return isIP(value) ? value : 'unknown';
}

export function publicRateLimit(header: string, options: LimitOptions, now = Date.now): RequestHandler {
  const limit = createPublicLimiter(options, now);
  return (req, res, next) => {
    const retryAfter = limit(trustedClient(req, header));
    if (!retryAfter) return next();
    res.set('Retry-After', String(retryAfter));
    res.status(429).json({ error: 'Too many requests, please slow down.' });
  };
}
