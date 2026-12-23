import { createHash, createHmac, randomBytes, scryptSync, scrypt, timingSafeEqual } from 'node:crypto';

/**
 * Staff credential primitives: password + mandatory TOTP, opaque session tokens.
 *
 * KEEP IN SYNC: the automailer and the receptionist deploy from separate
 * package roots, so the same file exists in both services
 * (render-automailer/server/security and voice-reception/artifacts/api-server/src/security).
 *
 * Accounts live in the STAFF_ACCOUNTS secret as a JSON array produced by
 * scripts/create-staff-account.mjs. Removing or replacing an entry revokes that
 * person's sessions, because each session is bound to its credential fingerprint.
 */
export interface StaffAccount {
  username: string;
  passwordHash: string; // scrypt$<salt base64url>$<hash base64url>
  totpSecret: string; // base32
}

export const STAFF_SESSION_SECONDS = 4 * 60 * 60;
export const STEP_UP_SECONDS = 5 * 60;

const SCRYPT = { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const HASH_PATTERN = /^scrypt\$([A-Za-z0-9_-]{22,})\$([A-Za-z0-9_-]{43})$/;
const SESSION_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export class StaffAuthNotConfiguredError extends Error {
  constructor(reason: string) {
    super(`Staff sign-in is not configured: ${reason}`);
    this.name = 'StaffAuthNotConfiguredError';
  }
}

/** Parse on use, and fail closed: one malformed entry disables sign-in. */
export function loadStaffAccounts(raw = process.env.STAFF_ACCOUNTS): StaffAccount[] {
  if (!raw) throw new StaffAuthNotConfiguredError('STAFF_ACCOUNTS is missing');
  let parsed: unknown;
  try { parsed = JSON.parse(raw); }
  catch { throw new StaffAuthNotConfiguredError('STAFF_ACCOUNTS is not valid JSON'); }
  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new StaffAuthNotConfiguredError('STAFF_ACCOUNTS has no accounts');
  }
  const seen = new Set<string>();
  return parsed.map((entry) => {
    const { username, passwordHash, totpSecret } = (entry ?? {}) as Record<string, unknown>;
    if (typeof username !== 'string' || !/^[a-z0-9._@+-]{2,100}$/.test(username) || seen.has(username) ||
        typeof passwordHash !== 'string' || !HASH_PATTERN.test(passwordHash) ||
        typeof totpSecret !== 'string' || !/^[A-Z2-7]{32,}$/.test(totpSecret)) {
      throw new StaffAuthNotConfiguredError('STAFF_ACCOUNTS contains an invalid or duplicate account');
    }
    seen.add(username);
    return { username, passwordHash, totpSecret };
  });
}

export function normalizeUsername(value: unknown): string {
  return typeof value === 'string' ? value.trim().toLowerCase().slice(0, 100) : '';
}

export function hashPassword(password: string): string {
  const salt = randomBytes(16);
  return `scrypt$${salt.toString('base64url')}$${scryptSync(password, salt, 32, SCRYPT).toString('base64url')}`;
}

// Unknown usernames cost the same work as known ones.
const DUMMY_HASH = `scrypt$${'A'.repeat(22)}$${'A'.repeat(43)}`;

function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [, salt, expected] = HASH_PATTERN.exec(stored)!;
  return new Promise((resolve, reject) => {
    scrypt(password, Buffer.from(salt, 'base64url'), 32, SCRYPT, (error, key) => {
      if (error) reject(error);
      else resolve(timingSafeEqual(key, Buffer.from(expected, 'base64url')));
    });
  });
}

function decodeBase32(value: string): Buffer {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const bytes: number[] = [];
  let buffer = 0;
  let bits = 0;
  for (const character of value) {
    buffer = ((buffer << 5) | alphabet.indexOf(character)) & 0xfff;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((buffer >> bits) & 0xff);
    }
  }
  return Buffer.from(bytes);
}

export function totpCode(secret: string, counter: number): string {
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(BigInt(counter));
  const digest = createHmac('sha1', decodeBase32(secret)).update(message).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  return String((digest.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

/**
 * Returns the matched time step, or null. The caller must reserve that step so
 * that an observed code cannot be used a second time.
 */
export function verifyTotp(secret: string, code: unknown, now = Date.now()): number | null {
  const candidate = typeof code === 'string' ? code.replace(/\s/g, '') : '';
  if (!/^\d{6}$/.test(candidate)) return null;
  const current = Math.floor(now / 30_000);
  let match: number | null = null;
  for (const counter of [current - 1, current, current + 1]) {
    if (timingSafeEqual(Buffer.from(totpCode(secret, counter)), Buffer.from(candidate))) match = counter;
  }
  return match;
}

export async function verifyStaffLogin(
  accounts: StaffAccount[], username: string, password: unknown, code: unknown,
): Promise<{ account: StaffAccount; counter: number } | null> {
  const account = accounts.find((entry) => entry.username === username);
  const candidate = typeof password === 'string' && password.length <= 1024 ? password : '';
  const passwordOk = await verifyPassword(candidate, account?.passwordHash ?? DUMMY_HASH);
  const counter = account ? verifyTotp(account.totpSecret, code) : null;
  return account && passwordOk && counter !== null ? { account, counter } : null;
}

export function hashToken(token: string): string {
  return createHash('sha512').update(token, 'utf8').digest('hex');
}

export function newSessionToken(): string {
  return randomBytes(32).toString('base64url');
}

export function accountFingerprint(account: StaffAccount): string {
  return hashToken(JSON.stringify([account.username, account.passwordHash, account.totpSecret]));
}

/** __Host- forces Secure, Path=/ and no Domain attribute in the browser. */
export const STAFF_COOKIE = '__Host-devocean_staff';

export function readSessionToken(cookieHeader: string | undefined): string | null {
  for (const part of (cookieHeader ?? '').split(';')) {
    const index = part.indexOf('=');
    if (index > 0 && part.slice(0, index).trim() === STAFF_COOKIE) {
      const token = part.slice(index + 1).trim();
      return SESSION_TOKEN_PATTERN.test(token) ? token : null;
    }
  }
  return null;
}

export function sessionCookie(token: string, maxAgeSeconds = STAFF_SESSION_SECONDS): string {
  return `${STAFF_COOKIE}=${token}; Path=/; Max-Age=${maxAgeSeconds}; HttpOnly; Secure; SameSite=Strict`;
}
