import { createHash, timingSafeEqual } from 'node:crypto';
import type { RequestHandler } from 'express';

const digest = (value: string) => createHash('sha512').update(value, 'utf8').digest();

/**
 * Machine-to-machine credential for the Cloudflare Pages Functions and the
 * receptionist backend. It opens the proxied public routes only; staff routes
 * additionally require a staff session (see staff-auth.ts).
 *
 * The header keeps its original name so services can be redeployed one at a
 * time. AUTOMAILER_SERVICE_KEY_PREVIOUS is an optional second accepted value,
 * set only while a key is being rotated and then deleted.
 */
export const requireServiceKey: RequestHandler = (req, res, next) => {
  const serviceKey = process.env.AUTOMAILER_SERVICE_KEY;
  if (!serviceKey) {
    res.status(503).json({ error: 'AUTOMAILER_SERVICE_KEY is not configured on the server' });
    return;
  }

  const providedKey = req.headers['x-admin-key'];
  if (typeof providedKey === 'string' && providedKey.length > 0) {
    // Hash first so even different-length credentials use fixed-size buffers.
    const provided = digest(providedKey);
    const accepted = [serviceKey, process.env.AUTOMAILER_SERVICE_KEY_PREVIOUS].filter(Boolean);
    if (accepted.some((key) => timingSafeEqual(provided, digest(key)))) {
      next();
      return;
    }
  }
  res.status(401).json({ error: 'Invalid or missing service key' });
};
