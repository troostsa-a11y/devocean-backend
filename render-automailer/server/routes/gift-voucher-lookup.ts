import type { Request, Response } from 'express';
import type { DatabaseService } from '../services/database';

const COOLDOWN_MS = 8_000;
const ATTEMPT_WINDOW_MS = 60 * 60 * 1000;
const MAX_ATTEMPTS = 20;
const MAX_SESSIONS = 2000;

/**
 * Bounds Stripe lookups for one checkout session. Concurrent callers share a
 * lookup; callers inside the cooldown, or past the hourly cap, use the stored
 * status. The signed Stripe webhook still activates vouchers independently.
 */
export function createReconcileGuard(reconcile: (sessionId: string) => Promise<void>, now = Date.now) {
  const sessions = new Map<string, { attempts: number; nextAt: number; until: number; running?: Promise<void> }>();
  return async (sessionId: string): Promise<void> => {
    const time = now();
    for (const [key, entry] of sessions) {
      if (entry.until <= time && !entry.running) sessions.delete(key);
    }
    let entry = sessions.get(sessionId);
    if (entry?.running) return entry.running;
    if (!entry) {
      if (sessions.size >= MAX_SESSIONS) return;
      entry = { attempts: 0, nextAt: 0, until: time + ATTEMPT_WINDOW_MS };
      sessions.set(sessionId, entry);
    }
    if (time < entry.nextAt || entry.attempts >= MAX_ATTEMPTS) return;
    entry.attempts++;
    const current = entry;
    current.running = reconcile(sessionId).finally(() => {
      current.running = undefined;
      current.nextAt = now() + COOLDOWN_MS;
    });
    return current.running;
  };
}

export function createVoucherConfirmHandler(deps: {
  database: () => DatabaseService | null;
  reconcile: (sessionId: string) => Promise<void>;
}) {
  return async (req: Request, res: Response) => {
    res.set('Cache-Control', 'no-store');
    const db = deps.database();
    if (!db) return res.status(503).json({ error: 'Database not available' });
    const sessionId = String(req.params.sessionId);
    if (!/^cs_[A-Za-z0-9_]{1,250}$/.test(sessionId)) return res.status(404).json({ error: 'Voucher not found' });
    try {
      let voucher = await db.getGiftVoucherByStripeSession(sessionId);
      if (!voucher) return res.status(404).json({ error: 'Voucher not found' });
      if (voucher.status === 'pending') {
        await deps.reconcile(sessionId);
        voucher = await db.getGiftVoucherByStripeSession(sessionId);
      }
      // The URL alone identifies the session, so personal details stay out of the
      // response unless the confirmation page needs them.
      if (voucher.status !== 'active' && voucher.status !== 'redeemed') {
        return res.json({ status: voucher.status, code: null });
      }
      res.json({
        status: voucher.status,
        code: voucher.code,
        amountUsd: Number(voucher.amountUsd),
        recipientName: voucher.recipientName || null,
      });
    } catch (err: any) {
      console.error('[GIFT_VOUCHER] confirm error:', err.message);
      res.status(500).json({ error: 'Could not load voucher details.' });
    }
  };
}

export function createVoucherValidateHandler(database: () => DatabaseService | null) {
  return async (req: Request, res: Response) => {
    const db = database();
    if (!db) return res.status(503).json({ error: 'Database not available' });
    const code = String(req.query.code || '').trim().toUpperCase();
    if (!code) return res.status(400).json({ error: 'code is required' });
    if (!/^[A-Z0-9-]{1,40}$/.test(code)) {
      return res.json({ valid: false, error: 'This voucher code is not valid.' });
    }
    try {
      const voucher = await db.getActiveGiftVoucherByCode(code);
      if (!voucher) return res.json({ valid: false, error: 'This voucher code is not valid.' });
      if (new Date(voucher.expiresAt) < new Date()) {
        return res.json({ valid: false, error: 'This voucher has expired.' });
      }
      res.json({ valid: true, amountUsd: Number(voucher.amountUsd), code: voucher.code });
    } catch (err: any) {
      console.error('[GIFT_VOUCHER] validate error:', err.message);
      res.json({ valid: false, error: 'Could not validate voucher.' });
    }
  };
}
