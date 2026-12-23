import type { Request, Response } from 'express';
import type { DatabaseService } from '../services/database';

const optional = (value: unknown, pattern: RegExp) =>
  value == null || (typeof value === 'string' && pattern.test(value));

/** Stores a short-lived GA4 attribution session. Old rows are removed on a timer. */
export function createTrackSessionHandler(database: () => DatabaseService | null) {
  return async (req: Request, res: Response) => {
    const { cid, lang, currency, country } = req.body || {};
    if (typeof cid !== 'string' || !/^[A-Za-z0-9._-]{1,64}$/.test(cid)) {
      return res.status(400).json({ error: 'Missing or invalid cid' });
    }
    if (!optional(lang, /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8}){0,3}$/) ||
        !optional(currency, /^[A-Z]{3}$/) || !optional(country, /^[A-Z]{2}$/)) {
      return res.status(400).json({ error: 'Invalid session details' });
    }
    const db = database();
    if (!db) return res.status(503).json({ error: 'Database not ready' });
    try {
      await db.createBookingSession({
        gaClientId: cid,
        language:   lang     ?? null,
        currency:   currency ?? null,
        country:    country  ?? null,
      });
      res.json({ ok: true });
    } catch (err: any) {
      console.error('[track-session] DB error:', err);
      res.status(500).json({ error: 'Internal error' });
    }
  };
}
