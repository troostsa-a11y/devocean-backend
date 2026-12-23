/**
 * Staff sessions live in an HttpOnly cookie set by the API. The browser sends
 * it automatically; no password or token is ever available to page scripts.
 */
export interface StaffSession {
  username: string;
  recentlyVerified: boolean;
}

export class StaffAuthError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

async function call<T>(path: string, body?: unknown): Promise<T> {
  const res = await fetch(`/api/auth${path}`, body === undefined ? { cache: "no-store" } : {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }).catch(() => { throw new StaffAuthError(0, "Could not reach server. Try again."); });
  const data = await res.json().catch(() => ({})) as T & { error?: string };
  if (!res.ok) throw new StaffAuthError(res.status, data.error ?? `The server returned ${res.status}. Try again.`);
  return data;
}

export const signIn = (username: string, password: string, code: string) =>
  call<{ username: string }>("", { username, password, code });
export const verifyCode = (code: string) => call<{ ok: true }>("/verify", { code });
export const signOut = () => call<{ ok: true }>("/logout", {});

/** Null means signed out; any other failure is thrown so it can be shown. */
export async function getStaffSession(): Promise<StaffSession | null> {
  try {
    return await call<StaffSession>("/session");
  } catch (error) {
    if (isUnauthorizedError(error)) return null;
    throw error;
  }
}

/** Older versions kept the raw admin password in this browser tab. */
export function removeLegacyToken(): void {
  try { sessionStorage.removeItem("mia_admin_token"); } catch { /* storage blocked */ }
}

export function isUnauthorizedError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "status" in error &&
    (error as { status: number }).status === 401
  );
}
