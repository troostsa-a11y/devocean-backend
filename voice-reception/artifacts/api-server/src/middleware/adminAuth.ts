import type { Request, RequestHandler, Response } from "express";
import { logger } from "../lib/logger";
import {
  STEP_UP_SECONDS, StaffAuthNotConfiguredError, accountFingerprint, hashToken,
  loadStaffAccounts, readSessionToken, type StaffAccount,
} from "../security/staffCredentials";
import { findStaffSession } from "../security/staffSessions";

export interface StaffSession { account: StaffAccount; tokenHash: string; verifiedAgeSeconds: number }

export function staffOf(res: Response): StaffSession | undefined {
  return res.locals.staff;
}

export function staffUnavailable(res: Response, error: unknown): void {
  const unconfigured = error instanceof StaffAuthNotConfiguredError;
  logger.error({ reason: unconfigured ? error.message : (error as Error)?.name }, "Staff authentication unavailable");
  res.status(503).json({
    error: unconfigured ? error.message : "Staff sign-in is temporarily unavailable. Please try again.",
  });
}

/**
 * Resolve the staff cookie once per request. Guests have no cookie and cost no
 * lookup. A 256-bit random token leaves nothing guessable to throttle here;
 * passwords and codes are only ever checked by the throttled /auth routes.
 */
export const resolveStaff: RequestHandler = async (req: Request, res, next) => {
  const token = readSessionToken(req.headers.cookie);
  if (!token) { next(); return; }
  try {
    const accounts = loadStaffAccounts();
    const tokenHash = hashToken(token);
    const session = await findStaffSession(tokenHash);
    const account = session && accounts.find((entry) => entry.username === session.username);
    if (account && accountFingerprint(account) === session.fingerprint) {
      res.locals.staff = { account, tokenHash, verifiedAgeSeconds: session.verifiedAgeSeconds } satisfies StaffSession;
    }
  } catch (error) { staffUnavailable(res, error); return; }
  next();
};

export const adminAuth: RequestHandler = (req, res, next) => {
  const staff = staffOf(res);
  if (!staff) {
    try { loadStaffAccounts(); } catch (error) { staffUnavailable(res, error); return; }
    res.status(401).json({ error: "Please sign in.", code: "session_required" });
    return;
  }
  // Individual audit trail for changes; reads would only add noise.
  if (req.method !== "GET") {
    logger.info({ staff: staff.account.username, method: req.method, path: req.baseUrl + req.path }, "Staff action");
  }
  next();
};

/** Use after adminAuth on destructive actions. */
export const requireRecentVerification: RequestHandler = (_req, res, next) => {
  const staff = staffOf(res);
  if (!staff || !(staff.verifiedAgeSeconds < STEP_UP_SECONDS)) {
    res.status(403).json({ error: "Confirm your authenticator code to continue.", code: "step_up_required" });
    return;
  }
  next();
};
