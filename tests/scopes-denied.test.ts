/**
 * Honcho refuses `scopes` from a key that isn't workspace-level (401 "Scope
 * membership requires a workspace-level key"). The session is still created
 * without them, the warning shows once, and later sessions don't try again.
 */

import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { loadConfig } from "../src/config.ts";
import { SCOPES_DENIED_NOTICE, createGateway } from "../src/honcho.ts";

const SAVED_ENV = { ...process.env };
const realFetch = globalThis.fetch;
beforeEach(() => {
  for (const key of Object.keys(process.env)) if (key.startsWith("HONCHO_")) delete process.env[key];
  const dir = mkdtempSync(join(tmpdir(), "dsh-scopes-"));
  process.env.HONCHO_CONFIG_PATH = join(dir, "config.json");
  process.env.HONCHO_API_KEY = "peer-scoped-key";
});
afterEach(() => {
  process.env = { ...SAVED_ENV };
  globalThis.fetch = realFetch;
});

test("a key that can't add scopes still gets its session; warns once; later sessions skip scopes", async () => {
  const sessionBodies: any[] = [];
  globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
    const path = new URL(url).pathname;
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    const now = new Date().toISOString();
    if (/\/sessions$/.test(path) && init.method === "POST") {
      sessionBodies.push(body);
      if (body?.scopes) {
        return new Response(JSON.stringify({ detail: "Scope membership requires a workspace-level key" }), {
          status: 401,
          headers: { "content-type": "application/json" },
        });
      }
    }
    const reply = { id: body?.id ?? "ws", metadata: {}, configuration: {}, created_at: now, is_active: true };
    return new Response(JSON.stringify(reply), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;

  const warnings: string[] = [];
  const cursorFile = join(mkdtempSync(join(tmpdir(), "dsh-cursors-")), "cursors.json");
  const gateway = createGateway(loadConfig(), { cursorFile, warn: (m) => warnings.push(m) });

  const first = await gateway.ensureSession("chat-a", process.cwd());
  const second = await gateway.ensureSession("chat-b", process.cwd());
  expect(first).toBeDefined();
  expect(second).toBeDefined();

  // chat-a: tried with scopes, then without; chat-b: never sends scopes.
  expect(sessionBodies.map((b) => Boolean(b.scopes))).toEqual([true, false, false]);
  expect(warnings).toEqual([SCOPES_DENIED_NOTICE]);
});
