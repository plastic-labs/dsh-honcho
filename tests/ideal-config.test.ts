/**
 * The plugin against a recorded fake Honcho, for the paths an e2e run can't
 * trigger cheaply: a subagent session (captured and tagged, never injected) and a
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

const userMessage = (text: string, source: object = { kind: "user" }) => ({
  type: "user/message",
  data: { content: [{ type: "text", text }], source },
});
const agentMessage = (text: string, senderSessionId: string) =>
  userMessage(text, { kind: "agent-message", form: "relay", senderSessionId });
const reply = (text: string) => ({
  type: "assistant/message",
  data: { turn: 1, step: 1, message: { content: [{ type: "text", text }] } },
});

/** Run one turn of a session with this header and log; returns the requests and memory blocks it caused. */
async function runTurn(id: string, header: object, events: object[]) {
  const configPath = join(mkdtempSync(join(tmpdir(), "dsh-honcho-sub-")), "config.json");
  writeFileSync(configPath, JSON.stringify({ hosts: { dsh: { apiKey: "test-key", peerName: "user" } } }));
  process.env.HONCHO_CONFIG_PATH = configPath;
  const honcho = fakeHoncho([]);
  try {
    const { ctx, fire, contexts } = stubContext(new Map([[id, { session: header, events }]]));
    apply(ctx as never, { configPath });
    const agent = { session: { id, header } };
    const entered = { kind: "enter", messages: [userMessage("hi").data] };
    const [decision] = await fire("agent/pre-step", { agent, messages: [], step: 1 }, async () => entered);
    await fire("agent/turn-stopping", { agent });
    const uploads = honcho.sent.filter((r) => r.path.endsWith("/messages"));
    return { sent: honcho.sent, uploads, contexts, injected: decision !== entered };
  } finally {
    honcho.restore();
  }
}

test("a subagent session is captured with subagent metadata and is not injected into", async () => {
  const header = { cwd: "/tmp", origin: "subagent", delegationDepth: 1, parentSession: "session-1" };
  const { sent, uploads, contexts, injected } = await runTurn("session-9", header, [
    agentMessage("Agent lead sent a message: Summarize src/.", "session-1"),
    agentMessage("A result from this subagent's own child.", "session-10"),
    userMessage("session-10 settled", { kind: "subagent-settled" }),
    reply("src/ holds the plugin."),
  ]);
  expect(uploads).toHaveLength(1);
  expect(uploads[0]!.path).toContain("/sessions/session-9/");
  const messages = uploads[0]!.body.messages.map((m: any) => [m.peer_id, m.content, m.metadata]);
  expect(messages).toEqual([
    [
      "user",
      "Agent lead sent a message: Summarize src/.",
      { subagent: true, parent_session_id: "session-1", handoff: true },
    ],
    ["dsh", "src/ holds the plugin.", { subagent: true, parent_session_id: "session-1" }],
  ]);
  expect(contexts).toEqual([]);
  expect(injected).toBe(false);
  expect(sent.some((r) => r.path.endsWith("/chat") || r.path.endsWith("/card"))).toBe(false);
});

test.each([
  ["normal", { cwd: "/tmp", delegationDepth: 0 }],
  ["side", { cwd: "/tmp", origin: "side", parentSession: "session-1", delegationDepth: 0 }],
])("a %s session's messages carry no metadata", async (kind, header) => {
  const { uploads } = await runTurn(`session-${kind}`, header, [
    userMessage("What is in src/?"),
    agentMessage("A subagent's result.", "session-1"),
    reply("The plugin."),
  ]);
  const messages = uploads.flatMap((r) => r.body.messages);
  expect(messages.map((m: any) => [m.peer_id, m.content])).toEqual([
    ["user", "What is in src/?"],
    ["dsh", "The plugin."],
  ]);
  for (const message of messages) expect(message.metadata).toBeUndefined();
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
