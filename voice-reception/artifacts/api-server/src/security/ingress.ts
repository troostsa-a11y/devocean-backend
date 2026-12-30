import type { RequestHandler } from "express";
import { clientAddress } from "./origins";
import { hashSecret } from "./secrets";

// Cheap process-local flood guard before JSON parsing and database access.
// Durable money/notification quotas are separate and shared across replicas.
export function ingressGuard(sessionLookup = false): RequestHandler {
  const clients = new Map<string, { count: number; until: number }>();
  let sweep = 0;
  return (req, res, next) => {
    if (sessionLookup && !req.headers.cookie) return next();
    if (!sessionLookup && req.method === "GET" && ["/health", "/healthz"].includes(req.path)) return next();
    const now = Date.now();
    if (sweep <= now) {
      sweep = now + 60_000;
      for (const [key, client] of clients) if (client.until <= now) clients.delete(key);
    }
    const staff = res.locals.staff;
    const key = hashSecret(staff ? `staff:${staff.account.username}` :
      `${req.path.startsWith("/auth") ? "auth" : "public"}:${clientAddress(req)}`);
    let client = clients.get(key);
    if (client && client.until <= now) { clients.delete(key); client = undefined; }
    if (!client) {
      // Bound memory without locking out all new clients when full.
      if (clients.size >= 10_000) clients.delete(clients.keys().next().value!);
      client = { count: 0, until: now + 60_000 };
      clients.set(key, client);
    }
    if (++client.count > (sessionLookup ? 180 : staff ? 120 : 60)) {
      res.setHeader("Retry-After", "60");
      res.status(429).json({ error: "Too many requests. Please try again later." });
      return;
    }
    next();
  };
}
