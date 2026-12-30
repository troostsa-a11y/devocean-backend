import { createHash } from 'node:crypto';
import type postgres from 'postgres';

export interface AttemptLimit { key: string; max: number; seconds: number }
export interface StoredStaffSession {
  username: string;
  fingerprint: string;
  /** Seconds since the last password/authenticator check. */
  verifiedAgeSeconds: number;
}

/**
 * Durable staff sessions and attempt counters. Only token hashes are stored.
 * Tables are created idempotently on first use, following the backend's
 * existing convention; a failed initialization is retryable and never admits.
 */
export function createStaffSessionStore(client: postgres.Sql) {
  let ready: Promise<unknown> | undefined;
  const init = () => {
    ready ??= client.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(638214, 2)`;
      await tx`
        CREATE TABLE IF NOT EXISTS staff_sessions (
          token_hash text PRIMARY KEY,
          username text NOT NULL,
          fingerprint text NOT NULL,
          verified_at timestamptz NOT NULL,
          expires_at timestamptz NOT NULL
        )`;
      await tx`
        CREATE TABLE IF NOT EXISTS staff_auth_attempts (
          bucket text PRIMARY KEY,
          count integer NOT NULL,
          expires_at timestamptz NOT NULL
        )`;
      await tx`ALTER TABLE staff_sessions ENABLE ROW LEVEL SECURITY`;
      await tx`ALTER TABLE staff_auth_attempts ENABLE ROW LEVEL SECURITY`;
    }).catch((error) => { ready = undefined; throw error; });
    return ready;
  };

  // Reserve before password hashing so concurrent requests cannot bypass the
  // IP ceiling. A successful check releases only its own window's charge.
  async function reserve(limits: AttemptLimit[]) {
    await init();
    const buckets = limits.map((limit) => ({
      ...limit, key: createHash('sha512').update(limit.key).digest('hex'),
    }));
    const charges = await client.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(638214, 3)`;
      await tx`DELETE FROM staff_auth_attempts WHERE expires_at <= clock_timestamp()`;
      const rows = await tx`
        SELECT bucket, count FROM staff_auth_attempts WHERE bucket IN ${tx(buckets.map((b) => b.key))}`;
      if (buckets.some((b) => Number(rows.find((row) => row.bucket === b.key)?.count ?? 0) >= b.max)) return null;
      const charged: { key: string; count: number; expiry: string }[] = [];
      for (const b of buckets) {
        const [row] = await tx`
          INSERT INTO staff_auth_attempts (bucket, count, expires_at)
          VALUES (${b.key}, 1, clock_timestamp() + ${b.seconds} * interval '1 second')
          ON CONFLICT (bucket) DO UPDATE SET count = staff_auth_attempts.count + 1
          RETURNING count, expires_at::text AS expiry`;
        charged.push({ key: b.key, count: row.count, expiry: row.expiry });
      }
      return charged;
    });
    if (!charges) return null;
    let released = false;
    return {
      counts: charges.map(item => item.count),
      async release() {
        if (released) return;
        released = true;
        await client.begin(async (tx) => {
          await tx`SELECT pg_advisory_xact_lock(638214, 3)`;
          for (const item of charges) {
            await tx`UPDATE staff_auth_attempts SET count = count - 1
              WHERE bucket = ${item.key} AND expires_at::text = ${item.expiry}`;
          }
        });
      },
    };
  }

  return {
    reserve,
    async consume(limits: AttemptLimit[]): Promise<boolean> {
      return !!await reserve(limits);
    },

    // Telemetry only: never consult this counter when admitting a login.
    async noteLoginFailure(seconds: number) {
      await init();
      const [row] = await client`
        INSERT INTO staff_auth_attempts (bucket, count, expires_at)
        VALUES ('failed-logins', 1, clock_timestamp() + ${seconds} * interval '1 second')
        ON CONFLICT (bucket) DO UPDATE SET
          count = CASE WHEN staff_auth_attempts.expires_at <= now() THEN 1 ELSE staff_auth_attempts.count + 1 END,
          expires_at = CASE WHEN staff_auth_attempts.expires_at <= now() THEN excluded.expires_at ELSE staff_auth_attempts.expires_at END
        RETURNING count`;
      if (row.count === 100) console.warn('[STAFF] 100 rejected sign-ins within 15 minutes');
    },

    async create(tokenHash: string, username: string, fingerprint: string, seconds: number): Promise<void> {
      await init();
      await client`DELETE FROM staff_sessions WHERE expires_at <= clock_timestamp()`;
      await client`
        INSERT INTO staff_sessions (token_hash, username, fingerprint, verified_at, expires_at)
        VALUES (${tokenHash}, ${username}, ${fingerprint}, clock_timestamp(),
          clock_timestamp() + ${seconds} * interval '1 second')`;
    },

    async get(tokenHash: string): Promise<StoredStaffSession | null> {
      await init();
      const [row] = await client`
        SELECT username, fingerprint, EXTRACT(EPOCH FROM (clock_timestamp() - verified_at)) AS age
        FROM staff_sessions WHERE token_hash = ${tokenHash} AND expires_at > clock_timestamp()`;
      return row ? { username: row.username, fingerprint: row.fingerprint, verifiedAgeSeconds: Number(row.age) } : null;
    },

    async markVerified(tokenHash: string): Promise<void> {
      await client`UPDATE staff_sessions SET verified_at = clock_timestamp() WHERE token_hash = ${tokenHash}`;
    },

    async revoke(tokenHash: string): Promise<void> {
      await init();
      await client`DELETE FROM staff_sessions WHERE token_hash = ${tokenHash}`;
    },
  };
}

export type StaffSessionStore = ReturnType<typeof createStaffSessionStore>;
