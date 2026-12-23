#!/usr/bin/env node
/**
 * Create, reset or remove a staff account for the website admin page and the
 * receptionist dashboard.
 *
 *   node scripts/create-staff-account.mjs <username>            create, or reset a lost password/authenticator
 *   node scripts/create-staff-account.mjs --remove <username>   remove
 *
 * Existing accounts are read from the STAFF_ACCOUNTS environment variable and
 * kept. Save the printed STAFF_ACCOUNTS value on BOTH Render services. Any
 * session belonging to a changed or removed account stops working at once.
 */
import { randomBytes, scryptSync } from 'node:crypto';

const args = process.argv.slice(2);
const remove = args[0] === '--remove';
const username = (remove ? args[1] : args[0])?.trim().toLowerCase();
if (!username || !/^[a-z0-9._@+-]{2,100}$/.test(username)) {
  console.error('Usage: node scripts/create-staff-account.mjs [--remove] <username>');
  process.exit(1);
}

let accounts;
try {
  accounts = JSON.parse(process.env.STAFF_ACCOUNTS || '[]');
  if (!Array.isArray(accounts)) throw new Error();
} catch {
  console.error('The current STAFF_ACCOUNTS value is not a JSON array. Fix or unset it first.');
  process.exit(1);
}
const existed = accounts.some((account) => account.username === username);
accounts = accounts.filter((account) => account.username !== username);

if (remove) {
  if (!existed) {
    console.error(`No account named ${username} in STAFF_ACCOUNTS.`);
    process.exit(1);
  }
  console.log(`Removed ${username}.`);
} else {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  // 32 divides 256 evenly, so the modulo introduces no bias.
  const totpSecret = Array.from(randomBytes(32), (byte) => alphabet[byte % 32]).join('');
  const password = randomBytes(18).toString('base64url');
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, 32, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  accounts.push({
    username,
    passwordHash: `scrypt$${salt.toString('base64url')}$${hash.toString('base64url')}`,
    totpSecret,
  });
  console.log(`${existed ? 'Reset' : 'Created'} ${username}. Give these to that person privately; they are shown once.\n`);
  console.log(`Password:          ${password}`);
  console.log(`Authenticator key: ${totpSecret}`);
  console.log(`Authenticator URI: otpauth://totp/${encodeURIComponent(`DEVOCEAN:${username}`)}?secret=${totpSecret}&issuer=DEVOCEAN`);
}
console.log('\nSTAFF_ACCOUNTS value to save as a secret on both Render services:\n');
console.log(JSON.stringify(accounts));
