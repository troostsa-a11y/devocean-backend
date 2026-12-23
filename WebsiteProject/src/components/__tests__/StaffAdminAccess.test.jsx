import React from 'react';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import AdminPage from '../AdminPage';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
const reply = (status, data) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });

it('signs in, confirms a code for a protected tab, retries it, and stores no credential', async () => {
  sessionStorage.setItem('devocean-admin-key', 'legacy');
  let verified = false;
  vi.stubGlobal('fetch', vi.fn(async (path) => {
    if (path === '/api/admin/session') return reply(401, { code: 'session_required' });
    if (path === '/api/admin/session/login') return reply(200, { username: 'ana' });
    if (path === '/api/admin/session/verify') { verified = true; return reply(200, { ok: true }); }
    if (path === '/api/admin/gift-vouchers') {
      return verified ? reply(200, { vouchers: [] }) : reply(403, { error: 'Confirm', code: 'step_up_required' });
    }
    throw new Error(`Unexpected request: ${path}`);
  }));
  render(<AdminPage />);
  fireEvent.change(await screen.findByTestId('input-staff-username'), { target: { value: 'ana' } });
  fireEvent.change(screen.getByTestId('input-staff-password'), { target: { value: 'pw' } });
  fireEvent.change(screen.getByTestId('input-staff-code'), { target: { value: '123456' } });
  fireEvent.click(screen.getByTestId('button-staff-sign-in'));

  fireEvent.click(await screen.findByTestId('tab-gift-vouchers'));
  fireEvent.change(await screen.findByTestId('input-staff-code'), { target: { value: '654321' } });
  fireEvent.click(screen.getByTestId('button-step-up-confirm'));
  expect(await screen.findByText(/0 vouchers issued|No gift vouchers/i)).toBeTruthy();
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(sessionStorage.length).toBe(0);
});
