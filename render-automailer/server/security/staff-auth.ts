import { isIP } from 'node:net';
import { networkKey } from './public-limits';
import { asyncHandler } from './async-handler';
import express, { type Request, type RequestHandler, type Response, type Router } from 'express';
import type { StaffSessionStore } from '../services/staff-session-store';
import {
  STAFF_SESSION_SECONDS, STEP_UP_SECONDS, StaffAuthNotConfiguredError, accountFingerprint, hashToken,
  loadStaffAccounts, newSessionToken, normalizeUsername, readSessionToken, sessionCookie,
  verifyStaffLogin, verifyTotp,
} from './staff-credentials';

const WINDOW = 15 * 60;

/**
 * Individual staff sign-in for /api/admin/*. Mount everything here behind
 * requireServiceKey: the browser reaches it only through the website's proxy,
 * which is also what makes the forwarded client address trustworthy.
 */
export function createStaffAuth(database: () => StaffSessionStore | null | undefined) {
  const store = () => {
    const value = database();
    if (!value) throw new StaffAuthNotConfiguredError('the database is unavailable');
    return value;
  };

  const fail = (res: Response, error: unknown) => {
    const configured = !(error instanceof StaffAuthNotConfiguredError);
    console.error('[STAFF] Authentication unavailable:', error instanceof Error ? error.message : error);
    res.status(503).json({
      error: configured ? 'Staff sign-in is temporarily unavailable. Please try again.' : (error as Error).message,
    });
  };

  const tooMany = (res: Response) => {
    res.set('Retry-After', String(WINDOW));
    res.status(429).json({ error: 'Too many attempts. Please try again in 15 minutes.' });
  };

  /** A code is accepted once, even inside its validity window. */
  const reserveCode = (username: string, counter: number) =>
    store().consume([{ key: `totp:${username}:${counter}`, max: 1, seconds: 180 }]);

  async function currentSession(req: Request) {
    const accounts = loadStaffAccounts();
    const token = readSessionToken(req.headers.cookie);
    if (!token) return null;
    const tokenHash = hashToken(token);
    const session = await store().get(tokenHash);
    const account = session && accounts.find((entry) => entry.username === session.username);
    if (!account || accountFingerprint(account) !== session.fingerprint) return null;
    return { account, tokenHash, verifiedAgeSeconds: session.verifiedAgeSeconds };
  }

  const requireStaff: RequestHandler = asyncHandler(async (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    try {
      const session = await currentSession(req);
      if (!session) {
        res.status(401).json({ error: 'Please sign in.', code: 'session_required' });
        return;
      }
      res.locals.staff = session;
      // Individual audit trail. Path only: query strings can hold guest details.
      console.log(`[STAFF] ${session.account.username} ${req.method} ${req.baseUrl}${req.path}`);
    } catch (error) {
      fail(res, error);
      return;
    }
    next();
  });

  /** Use after requireStaff on routes that expose bulk PII, money or guest mail. */
  const requireRecentVerification: RequestHandler = (_req, res, next) => {
    if (!(res.locals.staff?.verifiedAgeSeconds < STEP_UP_SECONDS)) {
      res.status(403).json({ error: 'Confirm your authenticator code to continue.', code: 'step_up_required' });
      return;
    }
    next();
  };

  const router: Router = express.Router();
  router.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });

  router.post('/login', asyncHandler(async (req, res) => {
    try {
      const accounts = loadStaffAccounts();
      const username = normalizeUsername(req.body?.username);
      const address = req.get('x-staff-client-ip');
      if (!address || !isIP(address)) throw new Error('Missing or invalid trusted client address');
      const ip = networkKey(address);
      const db = store();
      const attempt = await db.reserve([
        { key: `login:ip:${ip}`, max: 5, seconds: WINDOW },
        { key: `login:pair:${JSON.stringify([ip, username])}`, max: 5, seconds: WINDOW },
      ]);
      if (!attempt) { tooMany(res); return; }
      let verified: Awaited<ReturnType<typeof verifyStaffLogin>>;
      let rejected = false;
      try {
        const repeats = attempt.counts[1] - 1;
        if (repeats) await new Promise(resolve => setTimeout(resolve, 100 * 2 ** (repeats - 1)));
        verified = await verifyStaffLogin(accounts, username, req.body?.password, req.body?.code);
        if (!verified || !await reserveCode(username, verified.counter)) {
          rejected = true;
          console.warn('[STAFF] Rejected sign-in');
          void db.noteLoginFailure(WINDOW).catch(() => console.warn('[STAFF] Failure telemetry unavailable'));
          res.status(401).json({ error: 'Incorrect details, or a code that was already used. Wait for a new code and try again.' });
          return;
        }
      } finally {
        if (!rejected) await attempt.release();
      }
      const token = newSessionToken();
      await store().create(hashToken(token), username, accountFingerprint(verified.account), STAFF_SESSION_SECONDS);
      console.log(`[STAFF] ${username} signed in`);
      res.set('Set-Cookie', sessionCookie(token));
      res.json({ username });
    } catch (error) { fail(res, error); }
  }));

  router.get('/', requireStaff, (_req, res) => {
    res.json({ username: res.locals.staff.account.username });
  });

  router.post('/verify', requireStaff, asyncHandler(async (req, res) => {
    try {
      const { account, tokenHash } = res.locals.staff;
      if (!await store().consume([{ key: `verify:${account.username}`, max: 10, seconds: WINDOW }])) { tooMany(res); return; }
      const counter = verifyTotp(account.totpSecret, req.body?.code);
      if (counter === null || !await reserveCode(account.username, counter)) {
        res.status(400).json({ error: 'That code is wrong or was already used. Wait for a new code and try again.' });
        return;
      }
      await store().markVerified(tokenHash);
      res.json({ ok: true });
    } catch (error) { fail(res, error); }
  }));

  router.post('/logout', asyncHandler(async (req, res) => {
    try {
      const token = readSessionToken(req.headers.cookie);
      if (token) await store().revoke(hashToken(token));
      res.set('Set-Cookie', sessionCookie('', 0));
      res.json({ ok: true });
    } catch (error) { fail(res, error); }
  }));

  return { requireStaff, requireRecentVerification, router };
}
