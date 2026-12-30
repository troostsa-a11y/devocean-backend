import { Router, type Response } from "express";
import { logger } from "../lib/logger";
import { adminAuth, staffOf, staffUnavailable } from "../middleware/adminAuth";
import { AbuseLimitError, consumeLimits, reserveLogin, type Limit } from "../security/abuse";
import { clientAddress } from "../security/origins";
import {
  STEP_UP_SECONDS, accountFingerprint, hashToken, loadStaffAccounts, newSessionToken,
  normalizeUsername, readSessionToken, sessionCookie, verifyStaffLogin, verifyTotp,
} from "../security/staffCredentials";
import { createStaffSession, markStaffVerified, revokeStaffSession } from "../security/staffSessions";

const router = Router();
const WINDOW_MS = 15 * 60_000;

/** Count attempts before checking a credential. False once any limit is full. */
async function admit(limits: Limit[]): Promise<boolean> {
  try { await consumeLimits(limits); return true; }
  catch (error) { if (error instanceof AbuseLimitError) return false; throw error; }
}

/** A code is accepted once, even inside its validity window. */
const reserveCode = (username: string, counter: number) =>
  admit([{ key: `staff:totp:${username}:${counter}`, max: 1, windowMs: 180_000 }]);

function tooMany(res: Response): void {
  res.setHeader("Retry-After", WINDOW_MS / 1000);
  res.status(429).json({ error: "Too many attempts. Please try again in 15 minutes." });
}

router.post("/", async (req, res) => {
  try {
    const accounts = loadStaffAccounts();
    const username = normalizeUsername(req.body?.username);
    let release: () => Promise<void>;
    try { release = await reserveLogin(clientAddress(req), username); }
    catch (error) {
      if (error instanceof AbuseLimitError) { tooMany(res); return; }
      throw error;
    }
    let verified: Awaited<ReturnType<typeof verifyStaffLogin>>;
    let rejected = false;
    try {
      verified = await verifyStaffLogin(accounts, username, req.body?.password, req.body?.code);
      if (!verified || !await reserveCode(username, verified.counter)) {
        rejected = true;
        logger.warn("Rejected staff sign-in");
        res.status(401).json({ error: "Incorrect details, or a code that was already used. Wait for a new code and try again." });
        return;
      }
    } finally {
      if (!rejected) await release();
    }
    const token = newSessionToken();
    await createStaffSession(hashToken(token), username, accountFingerprint(verified.account));
    logger.info({ staff: username }, "Staff signed in");
    res.setHeader("Set-Cookie", sessionCookie(token));
    res.json({ username });
  } catch (error) { staffUnavailable(res, error); }
});

router.get("/session", adminAuth, (_req, res) => {
  const staff = staffOf(res)!;
  res.json({
    username: staff.account.username,
    // Leave time for the action that follows this check.
    recentlyVerified: staff.verifiedAgeSeconds < STEP_UP_SECONDS - 30,
  });
});

router.post("/verify", adminAuth, async (req, res) => {
  try {
    const { account, tokenHash } = staffOf(res)!;
    if (!await admit([{ key: `staff:verify:${account.username}`, max: 10, windowMs: WINDOW_MS }])) { tooMany(res); return; }
    const counter = verifyTotp(account.totpSecret, req.body?.code);
    if (counter === null || !await reserveCode(account.username, counter)) {
      res.status(400).json({ error: "That code is wrong or was already used. Wait for a new code and try again." });
      return;
    }
    await markStaffVerified(tokenHash);
    res.json({ ok: true });
  } catch (error) { staffUnavailable(res, error); }
});

router.post("/logout", async (req, res) => {
  try {
    const token = readSessionToken(req.headers.cookie);
    if (token) await revokeStaffSession(hashToken(token));
    res.setHeader("Set-Cookie", sessionCookie("", 0));
    res.json({ ok: true });
  } catch (error) { staffUnavailable(res, error); }
});

export default router;
