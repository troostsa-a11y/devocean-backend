import { isIP } from 'node:net';
import type { Request, RequestHandler } from 'express';

export const BOOKING_CLIENT_HEADER = 'x-booking-client-ip';
export const VOUCHER_CLIENT_HEADER = 'x-voucher-client-ip';

interface LimitOptions {
  perClient: number;
  global?: number;
  windowMs?: number;
}

/**
 * Per-client budget plus a high memory safety ceiling per route. Returns the
 * seconds to wait, or 0 when admitted. Only admitted requests create entries and
 * the whole map is cleared each window, so it never holds more than `global` keys.
 * Counters are per process and reset on restart.
 */
export function createPublicLimiter({ perClient, global = 10_000, windowMs = 60_000 }: LimitOptions, now = Date.now) {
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

export function networkKey(ip: string): string {
  if (isIP(ip) !== 6) return ip;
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

/**
 * Use only after requireServiceKey: our own proxies overwrite this header with
 * the address their edge saw. Forwarding headers are caller-controlled and are
 * never consulted; requests without a valid identity share one bucket.
 */
export function trustedClient(req: Request, header: string): string {
  const value = req.get(header) || '';
  return isIP(value) ? networkKey(value) : 'unknown';
}

export function publicRateLimit(header: string, options: LimitOptions, now = Date.now): RequestHandler {
  const limit = createPublicLimiter(options, now);
  return (req, res, next) => {
    res.locals.publicClient = trustedClient(req, header);
    const retryAfter = limit(res.locals.publicClient);
    if (!retryAfter) return next();
    res.set('Retry-After', String(retryAfter));
    res.status(429).json({ error: 'Too many requests, please slow down.' });
  };
}
