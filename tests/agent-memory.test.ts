/**
 * One DSH process can run several agents. The memory block is registered per
 * agent through `agent.ctx`, so each chat sees only its own scopes and card, a
 * resumed chat gets its own block, and a subagent gets none.
 */

import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { apply } from "../src/index.ts";
import { writeCursor } from "../src/capture.ts";
import { dataDir, envFor } from "../src/config.ts";

const SAVED_ENV = { ...process.env };
const realFetch = globalThis.fetch;
beforeEach(() => {
  for (const key of Object.keys(process.env)) if (key.startsWith("HONCHO_")) delete process.env[key];
});
afterEach(() => {
  process.env = { ...SAVED_ENV };
  globalThis.fetch = realFetch;
});

/** A fake Honcho whose chat answers are numbered, so each dialectic is recognisable. */
function fakeHoncho(card: string[]) {
  let answers = 0;
  globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
    const path = new URL(url).pathname;
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    let reply: unknown = { id: body?.id ?? "x", metadata: {}, configuration: {}, created_at: new Date().toISOString(), is_active: true };
    if (path.endsWith("/card")) reply = { peer_card: card };
    else if (path.endsWith("/messages")) reply = [];
    else if (path.endsWith("/chat")) reply = { content: `answer-${++answers}` };
    return new Response(JSON.stringify(reply), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
}

/** A cordis context reduced to what `apply()` touches; global contexts are recorded. */
function stubContext() {
  const handlers = new Map<string, Function[]>();
  const on = (name: string, handler: Function) => {
    handlers.set(name, [...(handlers.get(name) ?? []), handler]);
    return () => {};
  };
  const global: string[] = [];
  const ctx = {
    on,
    inject: (_names: string[], fn: Function) =>
      fn({ on, effect() {}, sessionQuery: { readSession: async () => ({ inheritedEventCount: 0, session: {}, events: [] }) }, commands: { register: () => () => {} } }),
    effect() {},
    get: () => undefined,
    systemPrompt: {
      section: () => () => {},
      context: (c: { text: string }) => (global.push(c.text), () => {}),
    },
    tools: { register: () => {} },
  };
  const fire = (name: string, ...args: unknown[]) =>
    Promise.all((handlers.get(name) ?? []).map((handler) => handler(...args)));
  return { ctx, fire, global };
}

/** A fake agent whose `ctx.systemPrompt` holds its own registrations. */
function agent(id: string, header: Record<string, unknown>) {
  const registered = new Map<string, string>();
  return {
    registered,
    session: { id, header },
    ctx: {
      systemPrompt: {
        context: (c: { name: string; text: string }) => {
          if (registered.has(c.name)) throw new Error(`duplicate context ${c.name}`);
          registered.set(c.name, c.text);
          return () => registered.delete(c.name);
        },
      },
    },
  };
}

const enter = async () => ({ kind: "enter", messages: [] });
const block = (a: ReturnType<typeof agent>) => a.registered.get("honcho:memory") ?? "";
const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

function setup() {
  const configPath = join(mkdtempSync(join(tmpdir(), "dsh-agents-")), "config.json");
  writeFileSync(configPath, JSON.stringify({ hosts: { dsh: { apiKey: "k", peerName: "user", workspace: "ws", schemaVersion: 2 } } }));
  fakeHoncho(["Prefers tabs"]);
  const stub = stubContext();
  apply(stub.ctx as never, { configPath });
  const cursorFile = join(dataDir(envFor(configPath)), "cursors.json");
  return { ...stub, cursorFile };
}

test("two agents in one process each see only their own scopes and card; a dialectic for A leaves B alone", async () => {
  const { fire, global } = setup();
  const a = agent("chat-a", { cwd: "/tmp/repo-alpha" });
  const b = agent("chat-b", { cwd: "/tmp/repo-beta" });
  await fire("agent/pre-step", { agent: a, messages: [], step: 1 }, enter);
  await fire("agent/pre-step", { agent: b, messages: [], step: 1 }, enter);
  await settle();

  expect(global).toEqual([]);
  expect(block(a)).toContain("repo-alpha");
  expect(block(a)).not.toContain("repo-beta");
  expect(block(b)).toContain("repo-beta");
  expect(block(b)).not.toContain("repo-alpha");
  expect(block(a)).toContain("Prefers tabs");

  // A's next dialectic (its 6th step) changes A's block only.
  const before = block(b);
  for (let step = 2; step <= 6; step++) await fire("agent/pre-step", { agent: a, messages: [], step }, enter);
  await settle();
  expect(block(a)).toContain("answer-3");
  expect(block(b)).toBe(before);
});

test("a resumed chat shows its own block, not another chat's", async () => {
  const { fire, cursorFile } = setup();
  const fresh = agent("chat-fresh", { cwd: "/tmp/repo-fresh" });
  await fire("agent/pre-step", { agent: fresh, messages: [], step: 1 }, enter);
  writeCursor("chat-old", 4, cursorFile);
  const resumed = agent("chat-old", { cwd: "/tmp/repo-old" });
  await fire("agent/pre-step", { agent: resumed, messages: [], step: 1 }, enter);
  await settle();

  expect(block(resumed)).toContain("repo-old");
  expect(block(resumed)).not.toContain("repo-fresh");
  expect(block(resumed)).toContain("Prefers tabs");
});

test("a subagent gets no block", async () => {
  const { fire, global } = setup();
  const parent = agent("chat-p", { cwd: "/tmp/repo-p" });
  const sub = agent("chat-sub", { cwd: "/tmp/repo-p", origin: "subagent", delegationDepth: 1 });
  await fire("agent/pre-step", { agent: parent, messages: [], step: 1 }, enter);
  await fire("agent/pre-step", { agent: sub, messages: [], step: 1 }, enter);
  await settle();
  expect(block(parent)).toContain("repo-p");
  expect(sub.registered.size).toBe(0);
  expect(global).toEqual([]);
});

test("disposing one agent forgets only its block", async () => {
  const { fire } = setup();
  const a = agent("chat-a", { cwd: "/tmp/repo-alpha" });
  const b = agent("chat-b", { cwd: "/tmp/repo-beta" });
  await fire("agent/pre-step", { agent: a, messages: [], step: 1 }, enter);
  await fire("agent/pre-step", { agent: b, messages: [], step: 1 }, enter);
  await settle();
  // dsh unwinds `agent.ctx` registrations itself; the plugin forgets the agent.
  a.registered.clear();
  await fire("agent/disposed", { agent: a });
  const before = block(b);
  // B carries on; nothing re-registers for A.
  for (let step = 2; step <= 6; step++) await fire("agent/pre-step", { agent: b, messages: [], step }, enter);
  await settle();
  expect(a.registered.size).toBe(0);
  expect(block(b)).not.toBe(before);
  expect(block(b)).toContain("repo-beta");
});
