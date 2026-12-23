// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest';
import { onRequest } from '../api/admin/[[path]].js';

const env = { AUTOMAILER_URL: 'https://automailer.example', AUTOMAILER_SERVICE_KEY: 'test-key' };
const request = (path, headers = {}, body = '{}') => ({
  env, request: new Request(`https://devoceanlodge.com${path}`, { method: 'POST', headers, body }),
});
afterEach(() => vi.unstubAllGlobals());

it('forwards the session cookie with trusted identity headers and relays Set-Cookie', async () => {
  const fetch = vi.fn(async () => new Response('{}', { headers: { 'Set-Cookie': 'a=b; HttpOnly' } }));
  vi.stubGlobal('fetch', fetch);
  const response = await onRequest(request('/api/admin/session/login', {
    Origin: 'https://devoceanlodge.com', Cookie: 's=1', 'CF-Connecting-IP': '192.0.2.1',
    'x-staff-client-ip': 'forged', 'x-admin-key': 'forged',
  }));
  const [url, options] = fetch.mock.calls[0];
  expect(url).toBe('https://automailer.example/api/admin/session/login');
  expect(options.headers).toMatchObject({ 'x-admin-key': 'test-key', 'x-staff-client-ip': '192.0.2.1', cookie: 's=1' });
  expect(response.headers.get('Set-Cookie')).toBe('a=b; HttpOnly');
  expect(response.headers.get('Cache-Control')).toBe('no-store');
});

it('rejects cross-site changes and never leaves the admin path', async () => {
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  expect((await onRequest(request('/api/admin/cancel', { Origin: 'https://evil.example' }))).status).toBe(403);
  expect((await onRequest(request('/api/admin/cancel'))).status).toBe(403);
  expect((await onRequest(request('/api/admin/%2e%2e/booking/checkout', { Origin: 'https://devoceanlodge.com' }))).status).toBe(404);
  expect((await onRequest({ ...request('/api/admin/cancel', { Origin: 'https://devoceanlodge.com' }), env: {} })).status).toBe(503);
  expect(fetch).not.toHaveBeenCalled();
});
