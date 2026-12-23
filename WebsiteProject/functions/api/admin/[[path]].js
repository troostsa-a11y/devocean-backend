/**
 * Cloudflare Pages Function — /api/admin/*
 * Required CF env vars: AUTOMAILER_URL, AUTOMAILER_SERVICE_KEY
 */
import { proxyStaffRequest } from '../../_lib/staff-proxy.js';

export async function onRequest({ request, env }) {
  return proxyStaffRequest({
    method: request.method,
    url: new URL(request.url),
    headers: request.headers,
    body: request.method === 'POST' ? await request.text() : undefined,
    clientIp: request.headers.get('CF-Connecting-IP'),
    env,
  });
}
