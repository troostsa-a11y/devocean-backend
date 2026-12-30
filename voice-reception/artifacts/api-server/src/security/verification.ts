import type { Request, Response } from "express";
import { AbuseLimitError, consumeLimits, creationLimits } from "./abuse";
import { clientAddress, originAllowed } from "./origins";

export function verificationConfig(res: Response) {
  const siteKey = process.env.TURNSTILE_SITE_KEY?.trim();
  const secret = process.env.TURNSTILE_SECRET_KEY?.trim();
  if (!siteKey || !secret) {
    res.status(503).json({ error: "Receptionist verification is not configured. Please contact the lodge directly." });
    return undefined;
  }
  return { siteKey, secret };
}

// Siteverify consumes the single-use proof. Only a verified creation can mint a
// capability; subsequent AI and enquiry budgets follow its server-side ID.
export async function admitCreation(req: Request, res: Response): Promise<boolean> {
  const config = verificationConfig(res);
  if (!config) return false;
  const token = req.body?.turnstileToken;
  const origin = req.headers.origin;
  if (typeof token !== "string" || !token.trim() || token.length > 2048 || !origin || !originAllowed(origin)) {
    res.status(403).json({ error: "Guest verification required. Please retry." });
    return false;
  }
  try {
    const response = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST", body: new URLSearchParams({ secret: config.secret, response: token }),
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw new Error("Verification unavailable");
    const proof = await response.json() as { success?: boolean; hostname?: string; action?: string };
    if (proof.success !== true || proof.action !== "guest_conversation" || proof.hostname !== new URL(origin).hostname) {
      res.status(403).json({ error: "Guest verification failed. Please retry." });
      return false;
    }
    if (res.destroyed) return false;
    await consumeLimits(creationLimits(clientAddress(req)));
    return true;
  } catch (error) {
    if (error instanceof AbuseLimitError) {
      res.setHeader("Retry-After", error.retryAfter);
      res.status(429).json({ error: error.message });
    } else res.status(503).json({ error: "Guest verification temporarily unavailable. Please try again." });
    return false;
  }
}
