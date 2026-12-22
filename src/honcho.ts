/**
 * Honcho SDK gateway: the one place that knows the SDK.
 *
 * Both peers join each session with Honcho's defaults (each observes itself,
 * neither observes the other), and every read is the user's own view: the user
 * peer, no `target`.
 */

import { Honcho, type Peer, type Session } from "@honcho-ai/sdk";
import { refreshCredential, sessionName, type ResolvedConfig } from "./config.js";
import { isScoped, markScoped, type CapturedMessage } from "./capture.js";
import { sessionScopes } from "./git.js";
import { HEADER_AGENT_MODEL, telemetryHeaders, telemetryIdentity, type TelemetryOverrides } from "./telemetry.js";

/** Honcho caps messages per request at 100; stay well inside it. */
const BATCH_LIMIT = 50;
const REQUEST_TIMEOUT_MS = 30_000;
/** Dialectic runs far past an ordinary request: ≈80s at `max`. */
const DIALECTIC_TIMEOUT_MS = 120_000;

/**
 * The periodic background dialectic, as 0.1.x ran it by default: a standing
 * question about the user, at `low` reasoning so a call every few turns stays
 * cheap, with the answer capped before it reaches the prompt. Fixed: these were
 * `injection.dialectic.*` settings before 0.2.0.
 */
export const BACKGROUND_DIALECTIC = {
  query:
    "In two or three sentences, what should I know about this user to work with them well? " +
    "Durable preferences, current projects, working style. Third person, factual, no questions.",
  reasoningLevel: "low",
  maxChars: 600,
  /** Run on the 1st user turn of a session, then every 5th (6th, 11th, …). */
  everyTurns: 5,
} as const;

export const REASONING_LEVELS = ["minimal", "low", "medium", "high", "max"] as const;
export type ReasoningLevel = (typeof REASONING_LEVELS)[number];

/** Conclusion reads skip explicit conclusions (facts restated from messages) and
 *  return only what Honcho derived. `in`, not `ne`: the query endpoint 500s on `ne`. */
export const DERIVED_ONLY = { level: { in: ["deductive", "inductive", "contradiction"] } };

export interface ChatOptions {
  /** Answer only from the sessions in this scope, or these scopes. */
  scope?: string | string[];
  /** Ask across the whole workspace instead of about the user. */
  workspace?: boolean;
  /** The dsh session the question is asked in, as 0.1.x did by default. */
  session?: { dshSessionId: string; cwd: string | undefined };
  /** Omitted: Honcho's default, as 0.1.x sent none. */
  reasoningLevel?: ReasoningLevel;
}

export interface Gateway {
  /** Create the Honcho session for a dsh session with both peers, attaching its
   *  repo and host scopes the first time only. Memoized per dsh session. */
  ensureSession(dshSessionId: string, cwd: string | undefined): Promise<Session>;
  upload(dshSessionId: string, cwd: string | undefined, messages: CapturedMessage[]): Promise<void>;
  /** The user's own peer card. */
  peerCard(): Promise<string[] | null>;
  chat(query: string, options: ChatOptions): Promise<string>;
  /** `BACKGROUND_DIALECTIC`'s question, from the user's own view, in this session. */
  backgroundDialectic(dshSessionId: string, cwd: string | undefined): Promise<string>;
  /** Workspace-wide message search. */
  searchMessages(query: string, limit: number): Promise<string[]>;
  /** The user's derived conclusions about themselves. */
  searchConclusions(query: string, limit: number): Promise<string[]>;
}

interface Clients {
  main: Honcho;
  /** Same workspace and key, with the long dialectic timeout and no retries. */
  dialectic: Honcho;
}

/**
 * @param telemetry - the identity fields only a running session knows (harness
 *   version, current model), read fresh before every batch: the model changes
 *   mid-session and the first requests are made before any model has answered.
 */
/** Shown once when the key can't add sessions to scopes. */
export const SCOPES_DENIED_NOTICE =
  "This Honcho key can't add sessions to scopes (that needs a workspace-level key), so sessions are saved without their repo and host scopes.";

/** Honcho refuses `scopes` from a key that isn't workspace-level (401 "Scope membership requires a workspace-level key"). */
export function isScopeDenied(error: unknown): boolean {
  const status = (error as { status?: unknown } | null)?.status;
  const message = error instanceof Error ? error.message : String(error);
  return (status === 401 || status === 403) && /scope membership/i.test(message);
}

export function createGateway(
  config: ResolvedConfig,
  deps: { cursorFile: string; telemetry?: () => TelemetryOverrides; warn?: (message: string) => void },
): Gateway {
  const telemetry = deps.telemetry ?? (() => ({}));

  /** Host and plugin, formatted once. Memoized on resolution only: the harness
   *  version can be unresolvable until dsh has booted. */
  let base: Record<string, string> | undefined;
  const baseHeaders = (hostVersion: string | undefined): Record<string, string> => {
    if (base) return base;
    const headers = telemetryHeaders(telemetryIdentity(hostVersion ? { hostVersion } : {}));
    return hostVersion ? (base = headers) : headers;
  };

  /** Bring a held client up to date: key, host/plugin, and the current model,
   *  which is written or deleted (core's merge cannot clear a field). The SDK
   *  reads both per request. */
  const sync = (client: Honcho, { hostVersion, model }: TelemetryOverrides): void => {
    const http = client.http as { apiKey?: string; defaultHeaders: Record<string, string> };
    http.apiKey = config.apiKey;
    Object.assign(http.defaultHeaders, baseHeaders(hostVersion));
    const value = model ? telemetryHeaders({ model })[HEADER_AGENT_MODEL] : undefined;
    if (value) http.defaultHeaders[HEADER_AGENT_MODEL] = value;
    else delete http.defaultHeaders[HEADER_AGENT_MODEL];
  };

  const build = (timeout: number, maxRetries: number) =>
    new Honcho({
      apiKey: config.apiKey,
      baseURL: config.baseUrl,
      workspaceId: config.workspace,
      timeout,
      maxRetries,
      defaultHeaders: {},
    });

  /**
   * The SDK caches its workspace get-or-create promise, rejections included, so
   * a client whose first call failed is dead for the life of the process. Any
   * failure drops the clients (and the peers built from them); the next batch
   * builds fresh ones.
   */
  let clients: Clients | undefined;
  let userPeer: Promise<Peer> | undefined;
  let dialecticUser: Promise<Peer> | undefined;
  const sessions = new Map<string, Promise<Session>>();
  /** The key can't add sessions to scopes (it isn't workspace-level): later sessions skip them. */
  let scopesDenied = false;

  const reset = (): void => {
    clients = undefined;
    userPeer = undefined;
    dialecticUser = undefined;
    sessions.clear();
  };

  /** Refresh the credential, then the held clients, and run `fn`. Call once per batch. */
  async function withClients<T>(fn: (c: Clients) => Promise<T>): Promise<T> {
    await refreshCredential(config).catch(() => null);
    const identity = telemetry();
    const c = (clients ??= { main: build(REQUEST_TIMEOUT_MS, 1), dialectic: build(DIALECTIC_TIMEOUT_MS, 0) });
    sync(c.main, identity);
    sync(c.dialectic, identity);
    try {
      return await fn(c);
    } catch (e) {
      if (clients === c) reset();
      throw e;
    }
  }

  /** The user peer on `client`, memoized. No message needs it: uploads name peers by id. */
  const peerOn = (client: Honcho, held: Promise<Peer> | undefined): Promise<Peer> =>
    held ?? client.peer(config.peerName);

  return {
    ensureSession(dshSessionId, cwd) {
      const existing = sessions.get(dshSessionId);
      if (existing) return existing;
      const created = withClients(async ({ main }) => {
        const scoped = isScoped(dshSessionId, deps.cursorFile);
        const scopes = scoped || scopesDenied ? [] : sessionScopes(cwd);
        const peers = [config.peerName, config.aiPeer];
        // One request: creates the session (or gets it on resume) with both
        // peers on Honcho's default observation, and the scopes the first time.
        try {
          const session = await main.session(sessionName(dshSessionId), {
            peers,
            ...(scopes.length ? { scopes } : {}),
          });
          if (!scoped && !scopesDenied) markScoped(dshSessionId, deps.cursorFile);
          return session;
        } catch (e) {
          // Only a workspace-level key may add a session to scopes; save it without them,
          // and leave it unmarked so a later workspace-level key can still scope it.
          if (!scopes.length || !isScopeDenied(e)) throw e;
          if (!scopesDenied) {
            scopesDenied = true;
            deps.warn?.(SCOPES_DENIED_NOTICE);
          }
          return main.session(sessionName(dshSessionId), { peers });
        }
      });
      sessions.set(dshSessionId, created);
      created.catch(() => {
        if (sessions.get(dshSessionId) === created) sessions.delete(dshSessionId);
      });
      return created;
    },

    async upload(dshSessionId, cwd, messages) {
      const session = await this.ensureSession(dshSessionId, cwd);
      const built = messages.map((m) => ({
        peerId: m.role === "user" ? config.peerName : config.aiPeer,
        content: m.content,
        ...(m.metadata ? { metadata: m.metadata } : {}),
      }));
      await withClients(async () => {
        for (let i = 0; i < built.length; i += BATCH_LIMIT) {
          await session.addMessages(built.slice(i, i + BATCH_LIMIT));
        }
      });
    },

    peerCard() {
      return withClients(async ({ main }) => {
        const user = await (userPeer = peerOn(main, userPeer));
        return user.getCard();
      });
    },

    async chat(query, { scope, workspace, session, reasoningLevel }) {
      const asked = session ? await this.ensureSession(session.dshSessionId, session.cwd) : undefined;
      return withClients(async ({ dialectic }) => {
        const options = {
          ...(scope ? { scope } : {}),
          ...(asked ? { session: asked.id } : {}),
          ...(reasoningLevel ? { reasoningLevel } : {}),
        };
        if (workspace) return (await dialectic.chat(query, options)) ?? "";
        const user = await (dialecticUser = peerOn(dialectic, dialecticUser));
        return (await user.chat(query, options)) ?? "";
      });
    },

    async backgroundDialectic(dshSessionId, cwd) {
      // Created on the main client; the SDK only needs the session's id here.
      const session = await this.ensureSession(dshSessionId, cwd);
      return withClients(async ({ dialectic }) => {
        const user = await (dialecticUser = peerOn(dialectic, dialecticUser));
        const answer = await user.chat(BACKGROUND_DIALECTIC.query, {
          session: session.id,
          reasoningLevel: BACKGROUND_DIALECTIC.reasoningLevel,
        });
        return (answer ?? "").trim().slice(0, BACKGROUND_DIALECTIC.maxChars);
      });
    },

    searchMessages(query, limit) {
      return withClients(async ({ main }) => {
        const results = await main.search(query, { limit });
        return results.map((r) => {
          const when = r.createdAt.slice(0, 16).replace("T", " ");
          return `[message ${r.peerId} ${when}] ${r.content.slice(0, 400)}`;
        });
      });
    },

    searchConclusions(query, limit) {
      return withClients(async ({ main }) => {
        const user = await (userPeer = peerOn(main, userPeer));
        const conclusions = await user.conclusionsOf(config.peerName).query(query, limit, undefined, DERIVED_ONLY);
        return conclusions.map((c) => `[conclusion:${c.level}] ${c.content.slice(0, 400)}`);
      });
    },
  };
}
