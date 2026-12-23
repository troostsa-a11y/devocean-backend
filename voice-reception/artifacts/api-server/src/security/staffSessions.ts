import { db, receptionStaffSessions as sessions } from "@workspace/db";
import { and, eq, gt, sql } from "drizzle-orm";
import { STAFF_SESSION_SECONDS } from "./staffCredentials";

export interface StoredStaffSession {
  username: string;
  fingerprint: string;
  verifiedAgeSeconds: number;
}

/** The database clock decides expiry, so replicas cannot disagree about it. */
export async function createStaffSession(tokenHash: string, username: string, fingerprint: string): Promise<void> {
  await db.insert(sessions).values({
    tokenHash, username, fingerprint, verifiedAt: sql`now()`,
    expiresAt: sql`now() + ${STAFF_SESSION_SECONDS} * interval '1 second'`,
  });
}

export async function findStaffSession(tokenHash: string): Promise<StoredStaffSession | null> {
  const [row] = await db.select({
    username: sessions.username, fingerprint: sessions.fingerprint,
    age: sql<string>`extract(epoch from (now() - ${sessions.verifiedAt}))`,
  }).from(sessions).where(and(eq(sessions.tokenHash, tokenHash), gt(sessions.expiresAt, sql`now()`))).limit(1);
  return row ? { username: row.username, fingerprint: row.fingerprint, verifiedAgeSeconds: Number(row.age) } : null;
}

export async function markStaffVerified(tokenHash: string): Promise<void> {
  await db.update(sessions).set({ verifiedAt: sql`now()` }).where(eq(sessions.tokenHash, tokenHash));
}

export async function revokeStaffSession(tokenHash: string): Promise<void> {
  await db.delete(sessions).where(eq(sessions.tokenHash, tokenHash));
}
