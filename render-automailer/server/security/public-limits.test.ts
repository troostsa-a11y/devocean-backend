import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { BOOKING_CLIENT_HEADER, createPublicLimiter, publicRateLimit } from './public-limits';
import { createReconcileGuard, createVoucherConfirmHandler } from '../routes/gift-voucher-lookup';
import { createTrackSessionHandler } from '../routes/track-session';

test('limits each client and the whole service, then recovers in the next window', () => {
  let time = 0;
  const limit = createPublicLimiter({ perClient: 2, global: 3 }, () => time);
  assert.equal(limit('a'), 0);
  assert.equal(limit('a'), 0);
  assert.equal(limit('a'), 60);
  assert.equal(limit('b'), 0);
  assert.equal(limit('c'), 60);
  time = 60_000;
  assert.equal(limit('c'), 0);
});

test('HTTP: forged forwarding headers cannot create new identities; tracking input is validated', async () => {
  const rows: any[] = [];
  const app = express().use(express.json());
  app.post('/limited', publicRateLimit(BOOKING_CLIENT_HEADER, { perClient: 1, global: 10 }), (_req, res) => { res.json({}); });
  app.post('/track', createTrackSessionHandler(() => ({ createBookingSession: async (row: any) => { rows.push(row); } }) as any));
  const server = app.listen(0);
  await once(server, 'listening');
  const post = (path: string, headers = {}, body: any = {}) =>
    fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
    });
  try {
    assert.equal((await post('/limited', { 'x-forwarded-for': '1.1.1.1' })).status, 200);
    const blocked = await post('/limited', { 'x-forwarded-for': '2.2.2.2', 'cf-connecting-ip': '3.3.3.3', [BOOKING_CLIENT_HEADER]: 'junk' });
    assert.equal(blocked.status, 429);
    assert.ok(Number(blocked.headers.get('retry-after')) > 0);
    assert.equal((await post('/limited', { [BOOKING_CLIENT_HEADER]: '192.0.2.1' })).status, 200);

    const good = { cid: '123.456', lang: 'pt-BR', currency: 'USD', country: 'MZ' };
    assert.equal((await post('/track', {}, good)).status, 200);
    for (const bad of [{ cid: 'x'.repeat(65) }, { lang: 'x'.repeat(5000) }, { lang: {} }, { currency: 'usd ' }, { country: 'Mozambique' }]) {
      assert.equal((await post('/track', {}, { ...good, ...bad })).status, 400);
    }
    assert.equal(rows.length, 1);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test('voucher reconciliation shares concurrent lookups, cools down and stops at the cap', async () => {
  let time = 0, calls = 0;
  let finish: () => void;
  const guard = createReconcileGuard(() => { calls++; return new Promise(resolve => { finish = resolve; }); }, () => time);
  const both = Promise.all([guard('cs_1'), guard('cs_1')]);
  finish!();
  await both;
  assert.equal(calls, 1);
  time = 7_999;
  await guard('cs_1');
  assert.equal(calls, 1);
  for (let i = 0; i < 30; i++) {
    time += 8_000;
    const run = guard('cs_1');
    finish!();
    await run;
  }
  assert.equal(calls, 20);
});

test('voucher confirmation activates once and returns only what the page needs', async () => {
  const voucher: any = {
    status: 'pending', code: null, amountUsd: '50', purchaserName: 'Buyer', recipientName: 'Friend', expiresAt: 'later',
  };
  const handler = createVoucherConfirmHandler({
    database: () => ({ getGiftVoucherByStripeSession: async () => ({ ...voucher }) }) as any,
    reconcile: createReconcileGuard(async () => {}),
  });
  const call = async () => {
    let body: any;
    const res: any = { set() {}, status() { return this; }, json(value: any) { body = value; } };
    await handler({ params: { sessionId: 'cs_test_abc123' } } as any, res);
    return body;
  };
  assert.deepEqual(await call(), { status: 'pending', code: null });
  Object.assign(voucher, { status: 'active', code: 'GV-AAAA-BBBB-CCCC' });
  assert.deepEqual(await call(), { status: 'active', code: 'GV-AAAA-BBBB-CCCC', amountUsd: 50, recipientName: 'Friend' });
});

test('ordinary activity at the old shared checkout cap does not lock out another client', () => {
  const limit = createPublicLimiter({ perClient: 10 });
  for (let network = 0; network < 6; network++) {
    for (let n = 0; n < 10; n++) assert.equal(limit(`network-${network}`), 0);
    assert.ok(limit(`network-${network}`) > 0);
  }
  assert.equal(limit('new-guest'), 0);
});
