// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest';
import { onRequestPost as checkout } from '../api/booking/checkout.js';
import { onRequestPost as availability } from '../api/booking/availability.js';
import { onRequestPost as quote } from '../api/booking/quote.js';
import { onRequestPost as nearest } from '../api/booking/nearest-available.js';
import { onRequestGet as calendar } from '../api/booking/calendar.js';
import { onRequestGet as confirm } from '../api/gift-voucher/confirm.js';
import { onRequestGet as validate } from '../api/gift-voucher/validate.js';
import { onRequestPost as track } from '../api/track-session.js';

afterEach(() => vi.unstubAllGlobals());
const env = { AUTOMAILER_URL: 'https://automailer.example', AUTOMAILER_SERVICE_KEY: 'test-key' };

function send(handler, method, headers, body = { cid: '123.456', lang: 'en-GB', currency: 'USD' }) {
  const fetchMock = vi.fn(async () => new Response('{}'));
  vi.stubGlobal('fetch', fetchMock);
  const request = new Request('https://devoceanlodge.com/api/x?session_id=cs_test_1&code=GV-1', {
    method, headers, ...(method === 'POST' ? { body: JSON.stringify(body) } : {}),
  });
  return handler({ request, env }).then(response => ({ response, options: fetchMock.mock.calls[0]?.[1] }));
}

it.each([
  ['checkout', checkout, 'POST', 'x-booking-client-ip'],
  ['availability', availability, 'POST', 'x-booking-client-ip'],
  ['quote', quote, 'POST', 'x-booking-client-ip'],
  ['nearest', nearest, 'POST', 'x-booking-client-ip'],
  ['calendar', calendar, 'GET', 'x-booking-client-ip'],
  ['track', track, 'POST', 'x-booking-client-ip'],
  ['confirm', confirm, 'GET', 'x-voucher-client-ip'],
  ['validate', validate, 'GET', 'x-voucher-client-ip'],
])('%s identifies the client only by the Cloudflare address', async (_name, handler, method, header) => {
  const forged = { [header]: '203.0.113.9', 'X-Forwarded-For': '203.0.113.9' };
  const real = await send(handler, method, { ...forged, 'CF-Connecting-IP': '192.0.2.1' });
  expect(real.options.headers[header]).toBe('192.0.2.1');
  expect((await send(handler, method, forged)).options.headers[header]).toBe('unknown');
});

it('validates tracking input and takes the country only from Cloudflare', async () => {
  const good = { cid: '123.456', lang: 'pt-BR', currency: 'USD', country: 'ZZ' };
  const sent = await send(track, 'POST', { 'cf-ipcountry': 'MZ' }, good);
  expect(JSON.parse(sent.options.body)).toEqual({ cid: '123.456', lang: 'pt-BR', currency: 'USD', country: 'MZ' });
  for (const bad of [null, { ...good, lang: 'x'.repeat(5000) }, { ...good, currency: 'usd' }, { ...good, cid: {} }]) {
    const result = await send(track, 'POST', {}, bad);
    expect(result.response.status).toBe(400);
    expect(result.options).toBeUndefined();
  }
});

it('rejects invalid booking counts before forwarding and keeps checkout capacity separate', async () => {
  const headers = { 'CF-Connecting-IP': '198.51.100.42' };
  const invalid = await send(availability, 'POST', headers, { adults: {} });
  expect(invalid.response.status).toBe(400);
  expect(invalid.options).toBeUndefined();
  for (let i = 0; i < 6; i++) expect((await send(nearest, 'POST', headers)).response.status).toBe(200);
  expect((await send(nearest, 'POST', headers)).response.status).toBe(429);
  expect((await send(checkout, 'POST', headers)).response.status).toBe(200);
  expect((await send(nearest, 'POST', { 'CF-Connecting-IP': '198.51.100.43' })).response.status).toBe(200);
});
