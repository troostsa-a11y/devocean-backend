import { createHash, timingSafeEqual } from "node:crypto";

const LEGACY_SHA256_PATTERN = /^[0-9a-f]{64}$/;

/** Versioned so stored hashes identify the algorithm that produced them. */
export function hashSecret(value: string): string {
  return `sha512:${createHash("sha512").update(value, "utf8").digest("hex")}`;
}

// Hashing first makes both buffers the same length, including for wrong-length
// input. Never use string equality to compare a credential.
export function secretsEqual(candidate: unknown, expected: string): boolean {
  const value = typeof candidate === "string" ? candidate : "";
  const a = createHash("sha512").update(value, "utf8").digest();
  const b = createHash("sha512").update(expected, "utf8").digest();
  return timingSafeEqual(a, b) && typeof candidate === "string" && value.length > 0;
}

/**
 * Checks a secret against its stored hash. Unprefixed SHA-256 hashes predate
 * versioning and are never written any more; callers must bound their age.
 */
export function matchesSecretHash(secret: string, storedHash: string): boolean {
  const presented = LEGACY_SHA256_PATTERN.test(storedHash)
    ? createHash("sha256").update(secret, "utf8").digest("hex")
    : hashSecret(secret);
  return secretsEqual(presented, storedHash);
}
