import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { readFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import express from "express";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { sql } from "drizzle-orm";
import * as schema from "@workspace/db/schema";

const state = vi.hoisted(() => ({ db: null as any }));
vi.mock("@workspace/db", async () => ({
  ...await import("@workspace/db/schema"),
  db: new Proxy({}, { get: (_target, property) => state.db[property].bind(state.db) }),
}));
vi.mock("../lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
import { hashSecret } from "./secrets";
import authRouter from "../routes/auth";
import { adminAuth, requireRecentVerification, resolveStaff } from "../middleware/adminAuth";
import { hashPassword, loadStaffAccounts, totpCode } from "./staffCredentials";

const secret = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
const password = "synthetic-staff-password";
let client: PGlite, server: Server, base: string;
const call = (path: string, body?: unknown, cookie = "") => fetch(base + path, {
  method: body ? "POST" : "GET", headers: { "Content-Type": "application/json", cookie },
  body: body ? JSON.stringify(body) : undefined,
});

beforeAll(async () => {
  vi.stubEnv("STAFF_ACCOUNTS", JSON.stringify([{ username: "ana", passwordHash: hashPassword(password), totpSecret: secret }]));
  client = new PGlite();
  await client.exec("CREATE TABLE conversations (id serial PRIMARY KEY, title text NOT NULL, created_at timestamp NOT NULL DEFAULT now())");
  for (const name of ["0002_jittery_hobgoblin", "0003_ordinary_starhawk"]) {
    await client.exec(await readFile(new URL(`../../../../lib/db/drizzle/${name}.sql`, import.meta.url), "utf8"));
  }
  state.db = drizzle(client, { schema });
  const app = express();
  app.use(resolveStaff, express.json());
  app.use("/auth", authRouter);
  app.get("/staff", adminAuth, (_req, res) => { res.json({ ok: true }); });
  app.get("/delete", adminAuth, requireRecentVerification, (_req, res) => { res.json({ ok: true }); });
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}, 15_000);
afterAll(async () => { server?.closeAllConnections(); server?.close(); await client?.close(); vi.unstubAllEnvs(); });

it("requires password plus a single-use code, expires, steps up, revokes and throttles", async () => {
  const step = Math.floor(Date.now() / 30_000);
  const login = (code: string, pass = password) => call("/auth", { username: "ana", password: pass, code });
  expect((await call("/staff")).status).toBe(401);
  expect((await login("")).status).toBe(401);
  expect((await login(totpCode(secret, step), "wrong")).status).toBe(401);
  await state.db.insert(schema.receptionAbuseBuckets).values([
    { key: hashSecret("login:account:ana"), count: 10, expiresAt: sql`now() + interval '15 minutes'` },
    { key: hashSecret("login:global"), count: 100, expiresAt: sql`now() + interval '15 minutes'` },
  ]);
  const response = await login(totpCode(secret, step));
  expect(response.status).toBe(200);
  expect(response.headers.get("set-cookie")).toMatch(/HttpOnly; Secure; SameSite=Strict/);
  const cookie = response.headers.get("set-cookie")!.split(";")[0];
  expect((await login(totpCode(secret, step))).status).toBe(401); // Replay.
  expect((await call("/delete", undefined, cookie)).status).toBe(200);

  await state.db.update(schema.receptionStaffSessions).set({ verifiedAt: sql`now() - interval '6 minutes'` });
  expect((await call("/staff", undefined, cookie)).status).toBe(200);
  expect((await call("/delete", undefined, cookie)).status).toBe(403);
  expect((await call("/auth/verify", { code: totpCode(secret, step + 1) }, cookie)).status).toBe(200);
  expect((await call("/delete", undefined, cookie)).status).toBe(200);

  expect((await login("")).status).toBe(401);
  expect((await login("")).status).toBe(401); // Fifth failure, excluding success.
  expect((await login("")).status).toBe(429);

  await state.db.update(schema.receptionStaffSessions).set({ expiresAt: sql`now()` });
  expect((await call("/staff", undefined, cookie)).status).toBe(401);
  await state.db.update(schema.receptionStaffSessions).set({ expiresAt: sql`now() + interval '1 hour'` });
  expect((await call("/auth/logout", {}, cookie)).status).toBe(200);
  expect((await call("/staff", undefined, cookie)).status).toBe(401);

  vi.stubEnv("STAFF_ACCOUNTS", "");
  expect(() => loadStaffAccounts()).toThrow(/not configured/);
  expect((await call("/staff")).status).toBe(503);
});
