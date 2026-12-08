/**
 * The plugin against a recorded fake Honcho, for the paths an e2e run can't
 * trigger cheaply: a subagent session (never injected or captured) and a
 * background dialectic that outlasts the first step's budget. Ordinary turns
 * (card once, no context(), capture, recall) are left to the e2e suite.
 */

import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { apply } from "../src/index.ts";

const SAVED_ENV = { ...process.env };
beforeEach(() => {
  for (const key of Object.keys(process.env)) if (key.startsWith("HONCHO_")) delete process.env[key];
});
afterEach(() => {
  process.env = { ...SAVED_ENV };
});

interface Sent {
  method: string;
  path: string;
  body: any;
}

/** A fake Honcho that records every request and answers with plausible bodies. */
function fakeHoncho(card: string[]) {
  const sent: Sent[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
    const path = new URL(url).pathname;
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    sent.push({ method: init.method ?? "GET", path, body });
    const now = new Date().toISOString();
    let reply: unknown = { id: body?.id ?? "x", metadata: {}, configuration: {}, created_at: now, is_active: true };
    if (path.endsWith("/card")) reply = { peer_card: card };
    else if (path.endsWith("/messages")) reply = [];
    else if (path.endsWith("/chat")) reply = { content: "They prefer tabs." };
    else if (path.endsWith("/conclusions/query")) reply = [];
    else if (path.endsWith("/search")) reply = [];
    return new Response(JSON.stringify(reply), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { sent, restore: () => (globalThis.fetch = realFetch) };
}

/** A cordis context reduced to what `apply()` touches, with a session log. */
function stubContext(log: Map<string, { session: object; events: object[] }>) {
  const handlers = new Map<string, Function[]>();
  const tools: { name: string; execute: Function }[] = [];
  const on = (name: string, handler: Function) => {
    handlers.set(name, [...(handlers.get(name) ?? []), handler]);
    return () => {};
  };
  const sessionQuery = { readSession: async (id: string) => ({ inheritedEventCount: 0, ...log.get(id)! }) };
  const commands = { register: () => () => {} };
  /** Every memory block registered as a runtime context, in order. */
  const contexts: string[] = [];
  const ctx = {
    on,
    inject: (_names: string[], fn: Function) => fn({ on, effect() {}, sessionQuery, commands }),
    effect() {},
    get: () => undefined,
    systemPrompt: {
      section: () => () => {},
      context: (c: { text: string }) => {
        contexts.push(c.text);
        return () => {};
      },
    },
    tools: { register: (tool: { name: string; execute: Function }) => tools.push(tool) },
  };
  const fire = (name: string, ...args: unknown[]) =>
    Promise.all((handlers.get(name) ?? []).map((handler) => handler(...args)));
  const call = (name: string, args: Record<string, unknown>, agent?: object) =>
    tools.find((tool) => tool.name === name)!.execute(args, agent ? { agent } : {});
  return { ctx, fire, call, contexts };
}

const userMessage = (text: string, kind = "user") => ({
  type: "user/message",
  data: { content: [{ type: "text", text }], source: { kind } },
});

test("a subagent session is neither injected into nor captured", async () => {
  const configPath = join(mkdtempSync(join(tmpdir(), "dsh-honcho-sub-")), "config.json");
  writeFileSync(configPath, JSON.stringify({ hosts: { dsh: { apiKey: "test-key", peerName: "user" } } }));
  const honcho = fakeHoncho([]);
  const log = new Map<string, { session: object; events: object[] }>();
  try {
    const { ctx, fire } = stubContext(log);
    apply(ctx as never, { configPath });
    const header = { cwd: "/tmp", origin: "subagent", delegationDepth: 1 };
    const agent = { session: { id: "session-9", header } };
    log.set("session-9", { session: header, events: [userMessage("Summarize src/ for the parent agent.")] });
    await fire("agent/pre-step", { agent, messages: [], step: 1 }, async () => ({ kind: "enter", messages: [] }));
    await fire("agent/turn-stopping", { agent });
    expect(honcho.sent).toEqual([]);
  } finally {
    honcho.restore();
  }
});

test("a dialectic that outlasts the first step's budget lands on a later request without another fetch", async () => {
  const configPath = join(mkdtempSync(join(tmpdir(), "dsh-honcho-slow-")), "config.json");
  writeFileSync(configPath, JSON.stringify({ hosts: { dsh: { apiKey: "k", peerName: "user", workspace: "ws", schemaVersion: 2 } } }));
  const honcho = fakeHoncho([]);
  const realFetch = globalThis.fetch;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    if (String(url).endsWith("/peers/user/chat")) await gate;
    return realFetch(url, init);
  }) as typeof fetch;
  try {
    const { ctx, fire, contexts } = stubContext(new Map());
    apply(ctx as never, { configPath });
    const agent = { session: { id: "s-2", header: { cwd: "/tmp" } } };
    const enter = async () => ({ kind: "enter", messages: [userMessage("hi").data] });
    const started = Date.now();
    await fire("agent/pre-step", { agent, messages: [], step: 1 }, enter);
    expect(Date.now() - started).toBeLessThan(6_000); // bounded by the first-step budget
    const sentBefore = honcho.sent.length;
    release();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(contexts.at(-1)).toContain("They prefer tabs.");
    expect(honcho.sent.length).toBe(sentBefore + 1); // only the dialectic itself completed
  } finally {
    globalThis.fetch = realFetch;
    honcho.restore();
  }
}, 10_000);
