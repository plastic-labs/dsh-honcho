/**
 * @honcho-ai/dsh-honcho — Honcho memory for DeepSeek Harness.
 *
 * Everything here is wiring. The seam choices and their justification live in
 * ARCHITECTURE.md; the short version:
 *
 *   agent/pre-step        once per session: fetch the peer card and inject it
 *                         (waterfall — the only awaited seam that runs before
 *                         the first model request). Every 5th step after that:
 *                         a background dialectic, never awaited, whose answer
 *                         joins the memory block. No context() calls.
 *   session/event         capture user/assistant turns; flush on compaction
 *   agent/turn-stopping   flush (serial, awaited at the turn boundary)
 *   ctx.effect disposer   final flush (the only awaited teardown dsh provides)
 */

import { join } from "node:path";
import Schema from "@deepseek-ai/schemastery";
import type { Context } from "@deepseek-ai/cordis";
// Type-only side-effect imports: cordis services and events reach `Context`
// through declaration merging, so each package we touch must be imported for
// its augmentation even though we call nothing from it directly.
import type { PreStepDecision } from "@deepseek-ai/dsh-agent";
import { createUserMessage, type ContextFormed } from "@deepseek-ai/dsh-llm";
import type {} from "@deepseek-ai/dsh-tools";
import type {} from "@deepseek-ai/dsh-session";
import type {} from "@deepseek-ai/dsh-system-prompt";
import type {} from "@deepseek-ai/dsh-session-query";
import type {} from "@deepseek-ai/dsh-commands";

declare module "@deepseek-ai/dsh-llm" {
  interface MessageSourceMap {
    honcho: { kind: "honcho" } & ContextFormed;
  }
}
import {
  apiKeyRefMove,
  apiKeyRefNotice,
  dataDir,
  loadConfig,
  migrateConfig,
  saveApiKeyRef,
  type ResolvedConfig,
} from "./config.js";
import { BACKGROUND_DIALECTIC, createGateway } from "./honcho.js";
import { hostVersion, modelFromSessionEvent, telemetryIdentity } from "./telemetry.js";
import { createCapture, isSubagent, readCursor, type Capture, type SessionHeaderLike } from "./capture.js";
import { DIRECTIVES, renderSessionStart } from "./memory.js";
import { createTools } from "./tools.js";
import { createCommand } from "./commands.js";
import { describeError } from "./errors.js";
import { sessionScopes } from "./git.js";
import { createLog } from "./log.js";
import { pauseNotice } from "./pause.js";

export const name = "honcho";

/** Hard requirements. Optional seams (`sessionQuery`, `commands`) are injected
 *  where they are used, so a deployment missing one degrades instead of
 *  refusing to load the plugin. */
export const inject = ["tools", "systemPrompt"];

/** Plumbing only. Settings live in `hosts.<host>` of `~/.honcho/config.json`. */
export interface Config {
  /** Override `~/.honcho/config.json`. Test seam; leave unset in normal use. */
  configPath?: string;
  /** Host key inside config.json. Change for a credential-isolated profile. */
  host?: string;
  /** 0.1.4's name of the env var holding the API key. A custom name is moved
   *  into `hosts.<host>.apiKey` as `${VAR}` once, then no longer read. */
  apiKeyRef?: string;
}

export const Config: Schema<Config> = Schema.object({
  configPath: Schema.string(),
  host: Schema.string().default("dsh"),
  apiKeyRef: Schema.string(),
});

/** Section/context sort orders. dsh gained `getSectionOrder`/`getContextOrder`
 *  for centrally-owned placements after 0.1.1-rc.2, so plain numbers are used
 *  instead — they work on every version. 650 sits between the harness's
 *  TEAM_POLICY (600) and PTC_ONLY (800); 500 would collide with PLAN_POLICY. */
const DIRECTIVES_ORDER = 650;
/** Runtime contexts are centrally allocated only up to 120, so memory sorts
 *  last among them, which is where the least policy-like content belongs. */
const MEMORY_ORDER = 500;

/** Name our runtime context registers under, and the key we look for in an
 *  assembly to detect that the composition is dropping it. */
const MEMORY_CONTEXT_NAME = "honcho:memory";

/** How long a session's first request may wait for the peer card. */
const FIRST_TURN_BUDGET_MS = 5_000;

/** What the plugin can register a prompt context through. */
interface ContextRegistry {
  context(context: { name: string; order: number; text: string; interpolate?: boolean }): () => void;
}

interface AgentLike {
  session?: { id?: string; header?: SessionHeaderLike };
  /** Agent-scoped context: what is registered through it reaches this agent alone
   *  and unwinds when the agent is disposed. */
  ctx?: { systemPrompt?: ContextRegistry };
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  return Promise.race([
    promise,
    new Promise<null>((resolve) => setTimeout(() => resolve(null), ms).unref?.()),
  ]).catch(() => null);
}

export function apply(ctx: Context, config: Config = {}): void {
  let resolved: ResolvedConfig;
  try {
    resolved = loadConfig({ configPath: config.configPath, host: config.host });
  } catch (e) {
    console.error(`[honcho] disabled — ${describeError(e)}`);
    return;
  }
  const dir = dataDir(resolved.env);
  const log = createLog(dir);
  const cursorFile = join(dir, "cursors.json");

  // Settings an older version left at the top level, under old names, or that
  // are no longer read: fixed in this host's block only. `loadConfig` already
  // read the file as this leaves it, so nothing waits on the write.
  // 0.1.4's `apiKeyRef`: a custom env var name moves into the block once, as a
  // `${VAR}` reference. The key is in effect for this run before the write lands.
  const keyMove = apiKeyRefMove(resolved, config.apiKeyRef);
  const keyMoved = keyMove
    ? saveApiKeyRef(resolved, keyMove).then(() =>
        log(
          `moved apiKeyRef "${keyMove.ref}" → hosts.${resolved.host}.apiKey as ${keyMove.reference} in ${resolved.path}; ` +
            "apiKeyRef is no longer read, so you can remove it from the plugin config.",
        ),
      )
    : Promise.resolve();
  if (!keyMove) {
    const notice = apiKeyRefNotice(resolved, config.apiKeyRef);
    if (notice) log(notice);
  }
  void keyMoved
    .then(() => migrateConfig(resolved))
    .then((changed) => {
      if (changed.length) log(`moved settings into hosts.${resolved.host} of ${resolved.path}: ${changed.join(", ")}`);
    })
    .catch((e: unknown) => log(`could not update ${resolved.path}: ${describeError(e)}`));
  for (const warning of resolved.warnings) log(`${warning} Run \`honcho doctor\` to fix it.`);
  for (const note of resolved.deprecations) log(note);
  if (!resolved.peerNameSet) {
    log(`peerName is not set in hosts.${resolved.host}; using "${resolved.peerName}". Set it with \`/honcho peer\`.`);
  }

  // ── telemetry ────────────────────────────────────────────────────────────

  // Which model answered, per dsh session: global `session/event` listeners see
  // subagent sessions too, so a subagent's model must not be reported for the
  // parent's turn. `turnSession` is the session whose turn is being served.
  const models = new Map<string, string>();
  let turnSession: string | undefined;

  const telemetryFor = () => ({
    hostVersion: hostVersion(),
    ...(turnSession ? { model: models.get(turnSession) } : {}),
  });

  // ── command (registered without a credential too: it is how you sign in) ─

  let capture: Capture | undefined;
  let lastCardAt: number | undefined;
  let lastCardError: string | undefined;

  ctx.inject(["commands"], (scoped) => {
    const commands = scoped.commands as unknown as { register(def: unknown): () => void };
    commands.register(
      createCommand(resolved, {
        capture: () => capture,
        sessionOf: (agent) => {
          const session = (agent as AgentLike)?.session;
          return { id: session?.id, cwd: session?.header?.cwd };
        },
        scopesFor: (cwd) => sessionScopes(cwd),
        lastCardAt: () => lastCardAt,
        lastCardError: () => lastCardError,
        telemetry: () => telemetryIdentity(telemetryFor()),
        log,
      }),
    );
  });

  if (!resolved.apiKey) {
    log(
      `not signed in — run \`/honcho login\`, or set HONCHO_API_KEY or apiKey in hosts.${resolved.host} of ` +
        `${resolved.path}. Memory is off.`,
    );
    return;
  }

  ctx.on("session/event", (session: { id?: string }, event: unknown) => {
    const model = modelFromSessionEvent(event);
    if (model && session.id) models.set(session.id, model);
  });

  const honcho = createGateway(resolved, { cursorFile, telemetry: telemetryFor, warn: log });

  // ── capture ──────────────────────────────────────────────────────────────

  // `ctx.sessionQuery` is an abstract seam, and services publish asynchronously:
  // a bare `ctx.get()` during apply() races whichever backend provides it and
  // would disable capture permanently on a lost race. `ctx.inject` waits for the
  // service, re-runs if it is replaced, and tears this down if it goes away.
  ctx.inject(["sessionQuery"], (scoped) => {
    const sessionQuery = scoped.sessionQuery as unknown as {
      readSession(id: string): Promise<never>;
    };

    const active = createCapture({
      readSession: (id) => sessionQuery.readSession(id),
      upload: (id, cwd, messages) => honcho.upload(id, cwd, messages),
      cursorFile,
      onError: (message) => log(`capture: ${message}`),
    });
    capture = active;

    scoped.on("session/event", (session: { id?: string }, event: { type?: string }) => {
      if (!session.id) return;
      if (event.type === "user/message" || event.type === "assistant/message") {
        active.schedule(session.id);
      } else if (event.type === "compaction/start") {
        // The lock brackets the whole operation, so this fires before any
        // history is shadowed. Last chance to capture what is about to go.
        void active.flush(session.id);
      }
    });

    scoped.on("agent/turn-stopping", async (payload: { agent: AgentLike }) => {
      const id = payload.agent.session?.id;
      if (id) await active.flush(id);
    });

    // Async disposers ARE awaited on unload. `session/flush` is not a
    // session-end signal and `session/disposed` is emit-only, so this is the
    // one place a final flush is guaranteed to complete.
    scoped.effect(() => async () => {
      await active.dispose();
      if (capture === active) capture = undefined;
    });

    log("capture on.");
  });

  // ── session-start injection ──────────────────────────────────────────────

  ctx.systemPrompt.section({ name: "honcho:directives", order: DIRECTIVES_ORDER, text: DIRECTIVES });

  // One DSH process can run several agents (`ctx.agents.roots()`), and subagents
  // run in the same process. So the memory block is registered per agent,
  // through `agent.ctx`, where it reaches that agent alone and unwinds with it.
  // dsh session id → that agent's dispose handle, and the agent itself.
  const blocks = new Map<string, () => void>();
  const agents = new Map<string, AgentLike>();
  /** Agents with a registered block, by the scope key dsh assembles their prompt under. */
  const blockScopes = new WeakSet<object>();
  /** Without `agent.ctx` (an older dsh), the block falls back to one global registration. */
  let globalOwner: string | undefined;
  let suppressed = false;

  // A composition can drop every runtime context — `suppressRuntimeContext()`
  // scope-wide, or `includeRuntimeContext: false` on the system-prompt plugin.
  // Either way the peer card silently stops reaching the model after turn 1,
  // so watch an actual assembly for an agent that has a block, rather than
  // trusting the registration. dsh assembles an agent's prompt with the agent
  // as its scope key; an assembly for any other scope is not checked.
  ctx.on("system-prompt/assemble", async (_assembly, context, next) => {
    const result = await next();
    const scope = (context as { scope?: object } | undefined)?.scope;
    const watched = scope ? blockScopes.has(scope) : globalOwner !== undefined;
    if (watched) {
      const present = result.contexts.some((c) => c.name === MEMORY_CONTEXT_NAME);
      if (!present && !suppressed) {
        suppressed = true;
        log("runtime context is suppressed by this composition — the peer card is not reaching the model after turn 1.");
      } else if (present && suppressed) {
        suppressed = false;
      }
    }
    return result;
  });

  // Forget an agent's block when dsh disposes the agent (its `agent.ctx`
  // registration unwinds on its own).
  ctx.on("agent/disposed" as any, (payload: { agent?: AgentLike }) => {
    const id = payload?.agent?.session?.id;
    if (!id) return;
    blocks.delete(id);
    agents.delete(id);
    if (globalOwner === id) globalOwner = undefined;
  });

  /** Per dsh session: what the memory block is built from, and the dialectic's state. */
  interface SessionMemory {
    card: string[] | null;
    scopes: string[];
    dialectic: string | null;
    dialecticInFlight: boolean;
    /** `agent/pre-step`s seen, which is what the dialectic cadence counts (as in 0.1.x). */
    steps: number;
  }
  const memories = new Map<string, SessionMemory>();
  const memoryOf = (id: string, cwd: string | undefined): SessionMemory => {
    let m = memories.get(id);
    if (!m) memories.set(id, (m = { card: null, scopes: sessionScopes(cwd), dialectic: null, dialecticInFlight: false, steps: 0 }));
    return m;
  };

  /**
   * Render one session's block from what is already fetched and register it for
   * that session's agent alone. No Honcho call.
   */
  function register(id: string, m: SessionMemory): string | null {
    const text = renderSessionStart(resolved.peerName, m.card, m.scopes, m.dialectic);
    if (!text) return null;
    const agent = agents.get(id);
    const scoped = agent?.ctx?.systemPrompt;
    // Dispose BEFORE registering: dsh rejects a duplicate context name within a
    // layer. Registered text reaches every later request, including after
    // compaction, without another fetch. `interpolate: false`: memory may
    // contain `{{…}}` (a GitHub Actions expression), which dsh would otherwise
    // try to resolve as a prompt variable.
    const entry = { name: MEMORY_CONTEXT_NAME, order: MEMORY_ORDER, text, interpolate: false };
    blocks.get(id)?.();
    blocks.delete(id);
    if (scoped && agent) {
      blocks.set(id, scoped.context(entry));
      blockScopes.add(agent as object);
    } else {
      // No agent-scoped registry: one global block, the most recent session's.
      if (globalOwner) blocks.get(globalOwner)?.();
      if (globalOwner) blocks.delete(globalOwner);
      blocks.set(id, ctx.systemPrompt.context(entry));
      globalOwner = id;
    }
    return text;
  }

  /** Fetch the peer card once for this session. */
  async function fetchCard(m: SessionMemory): Promise<void> {
    try {
      m.card = await honcho.peerCard();
      lastCardAt = Date.now();
      lastCardError = undefined;
    } catch (e) {
      lastCardError = describeError(e);
      log(`peer card fetch failed: ${lastCardError}`);
    }
  }

  /**
   * The background dialectic, as 0.1.x ran it: on the 1st step, then every 5th.
   * Never more than one in flight per session. Its answer re-renders the block
   * from what is already fetched; nothing else is fetched. Resolves when it has
   * landed, so the first step can wait on it within its budget.
   */
  function maybeDialectic(id: string, cwd: string | undefined, m: SessionMemory): Promise<void> | undefined {
    const every = BACKGROUND_DIALECTIC.everyTurns;
    if (m.dialecticInFlight || m.steps % every !== 1 % every) return undefined;
    m.dialecticInFlight = true;
    return honcho
      .backgroundDialectic(id, cwd)
      .then((answer) => {
        if (!answer) return;
        m.dialectic = answer;
        // Only this session's block changes; other chats keep theirs.
        if (blocks.has(id)) register(id, m);
        log(`dialectic: ${answer.length} chars`);
      })
      .catch((e: unknown) => log(`dialectic failed: ${describeError(e)}`))
      .finally(() => {
        m.dialecticInFlight = false;
      });
  }

  const started = new Set<string>();

  ctx.on(
    "agent/pre-step",
    async (
      payload: { agent: AgentLike; messages?: readonly unknown[]; step: number },
      next: () => Promise<PreStepDecision>,
    ): Promise<PreStepDecision> => {
      const session = payload.agent.session;
      const id = session?.id;
      if (id === undefined || isSubagent(session?.header)) return next();
      turnSession = id;
      agents.set(id, payload.agent);
      const cwd = session?.header?.cwd;
      const m = memoryOf(id, cwd);
      m.steps += 1;
      const dialectic = maybeDialectic(id, cwd, m);
      const first = !started.has(id);
      if (!first) return next();
      started.add(id);
      // A resumed session already carries its session-start block in its history,
      // so it doesn't wait; it still gets its own block, never another chat's,
      // from what this process knows, and again once its card arrives.
      if (readCursor(id, cursorFile) > 0) {
        register(id, m);
        void fetchCard(m).then(() => register(id, m));
        return next();
      }

      // The one awaited wait a session makes before its first request: the peer
      // card and the first dialectic, together, bounded. Later dialectics are
      // never awaited.
      await withTimeout(Promise.all([fetchCard(m), dialectic ?? Promise.resolve()]), FIRST_TURN_BUDGET_MS);
      const text = register(id, m);
      log(`session start: peer card ${m.card?.length ?? 0} items, dialectic ${m.dialectic ? "y" : "n"}, scopes ${m.scopes.join(", ")}`);
      const decision = await next();

      // A context registered during pre-step does not reach the request it was
      // registered for (verified against a live harness), so the first request
      // gets the block as a message too, which also keeps it in the history.
      if (text && decision.kind === "enter" && decision.messages.length > 0) {
        return {
          ...decision,
          messages: [
            ...decision.messages,
            createUserMessage({ content: [{ type: "text", text }], source: { kind: "honcho" } }),
          ],
        };
      }
      return decision;
    },
    { prepend: true },
  );

  // ── out of credits ───────────────────────────────────────────────────────

  // dsh session id → the reason its chat was told uploads are paused.
  const told = new Map<string, string>();

  ctx.on("agent/pre-step", async (payload: { agent: AgentLike }, next: () => Promise<PreStepDecision>): Promise<PreStepDecision> => {
    const decision = await next();
    const session = payload.agent.session;
    if (!session?.id || isSubagent(session.header) || decision.kind !== "enter" || decision.messages.length === 0) return decision;
    const reason = capture?.paused();
    if (reason === told.get(session.id)) return decision;
    if (reason) told.set(session.id, reason);
    else told.delete(session.id);
    return { ...decision, messages: [...decision.messages, pauseNotice(reason)] };
  });

  // ── tools ────────────────────────────────────────────────────────────────

  for (const tool of createTools(honcho)) {
    ctx.tools.register(tool);
  }

  // ── teardown ─────────────────────────────────────────────────────────────

  ctx.effect(() => () => {
    for (const dispose of blocks.values()) dispose();
    blocks.clear();
  });

  log(`ready — workspace ${resolved.workspace}, peer ${resolved.peerName}, ai peer ${resolved.aiPeer}`);
}
