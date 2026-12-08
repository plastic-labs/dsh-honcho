/**
 * The plugin end to end against a recorded fake Honcho: an older config file is
 * moved into `hosts.dsh`, a session starts with the peer card and no context()
 * call ever, capture sends what the user and assistant said (and nothing else) to a
 * Honcho session named after the dsh session with its repo and host scopes,
 * and `honcho_chat` reaches peer and workspace chat.
 */

import { afterEach, beforeEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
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
const assistantMessage = (text: string) => ({
  type: "assistant/message",
  data: { message: { content: [{ type: "text", text }] } },
});

test("upgrade, session start, capture and recall", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-honcho-ideal-"));
  const configPath = join(dir, "config.json");
  writeFileSync(
    configPath,
    JSON.stringify({
      apiKey: "test-key",
      peerName: "user",
      hosts: {
        dsh: { workspace: "ws", observationMode: "directional", injection: { perTurn: ["dialectic"] }, messageUpload: {} },
        harness: { workspace: "other", sessionStrategy: "global" },
      },
    }),
  );
  // A repo and a worktree of it: both are the repo's scope.
  const repo = join(dir, "my-repo");
  mkdirSync(repo);
  execFileSync("git", ["init", "-q"], { cwd: repo });
  execFileSync("git", ["-c", "user.name=u", "-c", "user.email=u@x", "commit", "-q", "--allow-empty", "-m", "i"], { cwd: repo });
  const worktree = join(dir, "my-repo-feature");
  execFileSync("git", ["worktree", "add", "-q", worktree], { cwd: repo });

  const honcho = fakeHoncho(["Name: user", "Prefers tabs"]);
  const log = new Map<string, { session: object; events: object[] }>();
  try {
    const { ctx, fire, call } = stubContext(log);
    apply(ctx as never, { configPath });

    // ── migration: settings land in hosts.dsh; the top level and other hosts stay ──
    await new Promise((resolve) => setTimeout(resolve, 200));
    const file = JSON.parse(readFileSync(configPath, "utf-8"));
    expect(file.hosts.dsh).toEqual({ workspace: "ws", apiKey: "test-key", peerName: "user", schemaVersion: 2 });
    expect(file.apiKey).toBe("test-key");
    expect(file.peerName).toBe("user");
    expect(file.hosts.harness).toEqual({ workspace: "other", sessionStrategy: "global" });

    // ── session start: the peer card, once ──
    const agent = { session: { id: "Session-7", header: { cwd: worktree } } };
    const enter = { kind: "enter", messages: [userMessage("hi").data] };
    const turn1 = await fire("agent/pre-step", { agent, messages: [], step: 1 }, async () => enter);
    const injected = JSON.stringify((turn1[0] as { messages: unknown[] }).messages.at(-1));
    expect(injected).toContain("Prefers tabs");
    expect(injected).toContain("`my-repo`");
    expect(honcho.sent.map((r) => r.path)).toContain("/v3/workspaces/ws/peers/user/card");

    const beforeTurn2 = honcho.sent.length;
    await fire("agent/pre-step", { agent, messages: [], step: 1 }, async () => enter);
    await fire("agent/pre-step", { agent, messages: [], step: 2 }, async () => enter);
    expect(honcho.sent.length).toBe(beforeTurn2); // nothing between dialectics
    expect(honcho.sent.some((r) => r.path.endsWith("/context"))).toBe(false);

    // ── capture ──
    const long = "x".repeat(50_000);
    log.set("Session-7", {
      session: { cwd: worktree },
      events: [
        userMessage("I prefer tabs over spaces."),
        userMessage("/honcho flush"),
        userMessage("<system-reminder>background</system-reminder>"),
        userMessage("<honcho-memory>card</honcho-memory>", "plugin"),
        { type: "tool/call", data: { name: "bash", arguments: JSON.stringify({ command: "pnpm build" }) } },
        assistantMessage(long),
      ],
    });
    await fire("agent/turn-stopping", { agent });

    const created = honcho.sent.filter((r) => r.method === "POST" && r.path === "/v3/workspaces/ws/sessions");
    expect(created).toHaveLength(1);
    expect(created[0]!.body.id).toBe("session-7");
    expect(created[0]!.body.scopes).toEqual(["my-repo", hostname().split(".")[0]!.toLowerCase().replace(/[^a-z0-9-_]/g, "-")]);
    expect(Object.keys(created[0]!.body.peers)).toEqual(["user", "dsh"]);

    const uploads = honcho.sent.filter((r) => r.path === "/v3/workspaces/ws/sessions/session-7/messages");
    const messages = uploads.flatMap((r) => r.body.messages) as { peer_id: string; content: string }[];
    expect(messages.map((m) => m.peer_id)).toEqual(["user", "dsh", "dsh", "dsh"]);
    expect(messages[0]!.content).toBe("I prefer tabs over spaces.");
    expect(messages.slice(1).map((m) => m.content.slice(0, 11))).toEqual(["[Part 1/3] ", "[Part 2/3] ", "[Part 3/3] "]);
    expect(messages.slice(1).map((m) => m.content.replace(/^\[Part \d\/3\] /, "")).join("")).toBe(long);

    // A later turn adds messages without re-creating the session or re-attaching scopes.
    log.get("Session-7")!.events.push(userMessage("and 2-space YAML"));
    await fire("agent/turn-stopping", { agent });
    expect(honcho.sent.filter((r) => r.path === "/v3/workspaces/ws/sessions")).toHaveLength(1);

    // ── recall ──
    const chatAbout = (query: string) =>
      honcho.sent.find((r) => r.path === "/v3/workspaces/ws/peers/user/chat" && r.body.query === query)!;

    // With no scope or workspace, the question 0.1.x asked: the user's own view,
    // in this session, at Honcho's default reasoning.
    expect(await call("honcho_chat", { query: "how do they indent?" }, agent)).toEqual({ text: "They prefer tabs." });
    expect(chatAbout("how do they indent?").body).toMatchObject({ session_id: "session-7" });
    expect(chatAbout("how do they indent?").body.reasoning_level).toBeUndefined();
    expect(chatAbout("how do they indent?").body.target).toBeUndefined();

    expect(await call("honcho_chat", { query: "tabs?", scope: "my-repo", reasoning_level: "low" }, agent)).toEqual({
      text: "They prefer tabs.",
    });
    expect(chatAbout("tabs?").body).toMatchObject({ query: "tabs?", scope: "my-repo", reasoning_level: "low" });
    expect(chatAbout("tabs?").body.session_id).toBeUndefined();
    expect(chatAbout("tabs?").body.target).toBeUndefined();

    await call("honcho_chat", { query: "who is here?", workspace: true }, agent);
    const workspaceChat = honcho.sent.find((r) => r.path === "/v3/workspaces/ws/chat")!;
    expect(workspaceChat.body).toMatchObject({ query: "who is here?" });
    expect(workspaceChat.body.reasoning_level).toBeUndefined();

    await call("honcho_search", { query: "tabs" });
    const conclusions = honcho.sent.find((r) => r.path.endsWith("/conclusions/query"))!;
    expect(conclusions.body.filters).toMatchObject({ level: { in: ["deductive", "inductive", "contradiction"] } });
  } finally {
    honcho.restore();
  }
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

test("the background dialectic runs on the 1st step and every 5th, from the user's view; no context() ever", async () => {
  const configPath = join(mkdtempSync(join(tmpdir(), "dsh-honcho-dialectic-")), "config.json");
  writeFileSync(configPath, JSON.stringify({ hosts: { dsh: { apiKey: "k", peerName: "user", workspace: "ws", schemaVersion: 2 } } }));
  const honcho = fakeHoncho(["Prefers tabs"]);
  const log = new Map<string, { session: object; events: object[] }>();
  try {
    const { ctx, fire, contexts } = stubContext(log);
    apply(ctx as never, { configPath });
    const agent = { session: { id: "s-1", header: { cwd: "/tmp" } } };
    const enter = async () => ({ kind: "enter", messages: [userMessage("hi").data] });
    const dialectics = () =>
      honcho.sent.filter((r) => r.path === "/v3/workspaces/ws/peers/user/chat" && r.body.query.startsWith("In two or three sentences"));

    for (let step = 1; step <= 11; step++) {
      await fire("agent/pre-step", { agent, messages: [], step }, enter);
      await new Promise((resolve) => setTimeout(resolve, 5)); // let a background call land
    }

    expect(dialectics()).toHaveLength(3); // steps 1, 6, 11
    for (const d of dialectics()) {
      expect(d.body).toMatchObject({ session_id: "s-1", reasoning_level: "low" });
      expect(d.body.target).toBeUndefined();
    }
    expect(honcho.sent.filter((r) => r.path.endsWith("/card"))).toHaveLength(1);
    expect(honcho.sent.some((r) => r.path.endsWith("/context") || r.path.includes("/representation"))).toBe(false);
    // The answer joins the memory block next to the peer card.
    expect(contexts.at(-1)).toContain("Prefers tabs");
    expect(contexts.at(-1)).toContain("[What Honcho concludes about user]\nThey prefer tabs.");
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
