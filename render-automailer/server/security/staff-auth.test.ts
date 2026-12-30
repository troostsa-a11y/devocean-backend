import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import postgres from 'postgres';
import { createStaffSessionStore } from '../services/staff-session-store';
import { createStaffAuth } from './staff-auth';
import { requireServiceKey } from './service-auth';
import { hashToken, hashPassword, loadStaffAccounts, totpCode } from './staff-credentials';

const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'; // RFC 6238 test key
const password = 'synthetic-staff-password';
const account = (username: string) => ({ username, passwordHash: hashPassword(password), totpSecret: secret });

test('TOTP matches the RFC 6238 vector and malformed account configuration fails closed', () => {
  assert.equal(totpCode(secret, 1), '287082');
  for (const raw of ['', '[]', '{', '[{"username":"a"}]', JSON.stringify([account('dup'), account('dup')])]) {
    assert.throws(() => loadStaffAccounts(raw), /not configured/);
  }
});

test('admin routes need the proxy key, an individual MFA session, and recent verification', async (t) => {
  // Disposable database, as in inquiry-quota.test.ts: never the lodge database.
  try { execFileSync('initdb', ['--version'], { stdio: 'ignore' }); }
  catch { t.skip('PostgreSQL test binaries unavailable'); return; }
  const directory = mkdtempSync(join(tmpdir(), 'staff-auth-'));
  const data = join(directory, 'db');
  const saved = { key: process.env.AUTOMAILER_SERVICE_KEY, accounts: process.env.STAFF_ACCOUNTS };
  let client: ReturnType<typeof postgres> | undefined;
  let server: ReturnType<express.Express['listen']> | undefined;
  let started = false;
  try {
    execFileSync('initdb', ['-D', data, '-A', 'trust', '--no-locale'], { stdio: 'ignore' });
    execFileSync('pg_ctl', ['-D', data, '-l', join(directory, 'postgres.log'), '-o', `-k ${directory} -h '' -p 16433`, '-w', 'start'], { stdio: 'ignore' });
    started = true;
    client = postgres({ host: directory, port: 16433, database: 'postgres', username: userInfo().username, onnotice: () => {} });
    process.env.AUTOMAILER_SERVICE_KEY = 'synthetic-service-key';
    process.env.STAFF_ACCOUNTS = JSON.stringify([account('ana'), account('ben')]);

    const store = createStaffSessionStore(client);
    const auth = createStaffAuth(() => store);
    const app = express();
    app.use(express.json());
    app.use('/api/admin/session', requireServiceKey, auth.router);
    app.use('/api/admin', requireServiceKey, auth.requireStaff);
    app.get('/api/admin/plain', (_req, res) => { res.json({ ok: true }); });
    app.get('/api/admin/export', auth.requireRecentVerification, (_req, res) => { res.json({ ok: true }); });
    server = app.listen(0);
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/admin`;
    const call = (path: string, body?: unknown, headers: Record<string, string> = {}) => fetch(base + path, {
      method: body ? 'POST' : 'GET',
      headers: { 'Content-Type': 'application/json', 'x-admin-key': 'synthetic-service-key', ...headers },
      body: body ? JSON.stringify(body) : undefined,
    });
    const step = () => Math.floor(Date.now() / 30_000);
    const login = (username: string, code: string, ip: string, pass = password) =>
      call('/session/login', { username, password: pass, code }, { 'x-staff-client-ip': ip });

    // The service key alone is no longer an administrator.
    assert.equal((await call('/plain')).status, 401);
    assert.equal((await login('ana', '', 'invalid')).status, 503);
    assert.equal((await login('ana', '', '2001:db8::1')).status, 401);
    assert.equal((await login('ana', totpCode(secret, step()), '2001:db8::1', 'wrong')).status, 401);

    // Full legacy shared counters must never veto a valid login.
    await client`INSERT INTO staff_auth_attempts (bucket, count, expires_at) VALUES
      (${hashToken('login:account:ana')}, 10, now() + interval '15 minutes'),
      (${hashToken('login:global')}, 100, now() + interval '15 minutes'),
      ('failed-logins', 100, now() + interval '15 minutes') ON CONFLICT (bucket) DO UPDATE SET count = excluded.count`;
    const first = step();
    const response = await login('ana', totpCode(secret, first), '2001:db8::1');
    assert.equal(response.status, 200);
    const setCookie = response.headers.get('set-cookie')!;
    assert.match(setCookie, /HttpOnly; Secure; SameSite=Strict/);
    const cookie = setCookie.split(';')[0];
    assert.equal((await login('ana', totpCode(secret, first), '2001:db8::1')).status, 401, 'a code works once');
    assert.equal((await call('/plain', undefined, { cookie })).status, 200);
    assert.equal((await call('/export', undefined, { cookie })).status, 200);
    assert.equal((await call('/plain', undefined, { cookie, 'x-admin-key': 'x' })).status, 401);

    await client`UPDATE staff_sessions SET verified_at = verified_at - interval '6 minutes'`;
    assert.equal((await call('/plain', undefined, { cookie })).status, 200);
    const stepUp = await call('/export', undefined, { cookie });
    assert.equal(stepUp.status, 403);
    assert.equal((await stepUp.json() as any).code, 'step_up_required');
    assert.equal((await call('/session/verify', { code: '12345' }, { cookie })).status, 400);
    assert.equal((await call('/session/verify', { code: totpCode(secret, first + 1) }, { cookie })).status, 200);
    assert.equal((await call('/export', undefined, { cookie })).status, 200);

    // The successful login did not count. Only the fifth failure fills this IP.
    assert.equal((await login('ana', 'x', '2001:db8::1')).status, 401);
    assert.equal((await login('ana', 'x', '2001:db8::1')).status, 401);
    assert.equal((await login('ana', 'x', '2001:db8::2')).status, 429);

    assert.equal((await login('ana', 'x', '2001:db8:0:1::1')).status, 401);

    // Replacing one person's credentials revokes only that person.
    const ben = (await login('ben', totpCode(secret, step()), '192.0.2.5')).headers.get('set-cookie')!.split(';')[0];
    process.env.STAFF_ACCOUNTS = JSON.stringify([account('ana'), loadStaffAccounts()[1]]);
    assert.equal((await call('/plain', undefined, { cookie })).status, 401);
    assert.equal((await call('/plain', undefined, { cookie: ben })).status, 200);
    assert.equal((await call('/session/logout', {}, { cookie: ben })).status, 200);
    assert.equal((await call('/plain', undefined, { cookie: ben })).status, 401);

    delete process.env.STAFF_ACCOUNTS;
    assert.equal((await call('/plain')).status, 503);
  } finally {
    for (const [name, value] of [['AUTOMAILER_SERVICE_KEY', saved.key], ['STAFF_ACCOUNTS', saved.accounts]] as const) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
    server?.close();
    server?.closeAllConnections();
    await client?.end();
    if (started) execFileSync('pg_ctl', ['-D', data, '-m', 'immediate', '-w', 'stop'], { stdio: 'ignore' });
    rmSync(directory, { recursive: true, force: true });
  }
});
