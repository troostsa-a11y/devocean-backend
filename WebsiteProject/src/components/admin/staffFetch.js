/**
 * Requests to the staff API. They stay on this origin so the browser sends the
 * HttpOnly session cookie; no credential is ever available to page scripts.
 */
let handlers = {};
let pendingVerification = null;

/** AdminPage registers onSignedOut() and confirmCode() => Promise<boolean>. */
export function setStaffHandlers(next) {
  handlers = next;
  return () => { if (handlers === next) handlers = {}; };
}

export async function staffFetch(path, options = {}) {
  const send = () => fetch(path, { ...options, credentials: 'same-origin', cache: 'no-store' });
  const response = await send();
  if (response.status === 401) handlers.onSignedOut?.();
  if (response.status !== 403 || !handlers.confirmCode) return response;
  const { code } = await response.clone().json().catch(() => ({}));
  if (code !== 'step_up_required') return response;
  // Parallel requests share one prompt, and each request retries only once.
  pendingVerification ??= handlers.confirmCode().finally(() => { pendingVerification = null; });
  return await pendingVerification ? send() : response;
}

/** JSON POST for the sign-in endpoints; rejects with a readable message. */
export async function postSession(action, body = {}) {
  const response = await fetch(`/api/admin/session/${action}`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw Object.assign(new Error(data.error || `The server returned ${response.status}. Please try again.`), { status: response.status });
  }
  return data;
}
