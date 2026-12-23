/**
 * Turn capture.
 *
 * dsh already owns a durable, replayable session log, so this does NOT keep a
 * message queue. It keeps a CURSOR: an event count per dsh session, persisted
 * to disk and advanced only after a successful upload. On each flush we
 * re-derive the unsent slice from `ctx.sessionQuery.readSession()`. Retry
 * across network failure, crash durability, and torn-write tolerance all fall
 * out of that, with no queue format to own.
 *
 * What is sent: every user and assistant message, redacted, split into parts
 * when long. A subagent session is sent too, tagged in metadata, with the parent
 * agent's prompts kept as its user turns. Not sent: harness-injected text, slash
 * commands and tool activity.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { describeError } from "./errors.js";
import { outOfCredits } from "./pause.js";
import { redactSecrets } from "./redact.js";

export interface CapturedMessage {
  role: "user" | "assistant";
  content: string;
  /** Only on messages from a subagent session. */
  metadata?: SubagentMetadata;
}

/** Marks a subagent session's messages. The same keys as the other Honcho plugins. */
export interface SubagentMetadata extends Record<string, unknown> {
  subagent: true;
  /** The parent's dsh session id, which is also its Honcho session's name. */
  parent_session_id?: string;
  /** The parent agent wrote this user turn, not the user. */
  handoff?: true;
}

/** Longer messages are split into `[Part i/N]` messages of at most this many characters, never cut. */
export const MAX_MESSAGE_CHARS = 24_000;

/** Minimal shape of a durable session event we care about. */
interface LogEvent {
  type?: string;
  data?: unknown;
}

interface ContentBlock {
  type?: string;
  text?: string;
}

function extractText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return (content as ContentBlock[])
    .filter((b) => b && b.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("");
}

/**
 * Prompts the harness injected rather than the user typing them. dsh commits
 * these as ordinary `user/message` events, and claude-honcho filters the same
 * shapes out of its transcript before upload.
 */
const HARNESS_INJECTED = [
  /^<[a-z-]+-reminder>/i,
  /^<command-(?:name|message|args)>/i,
  /^\[SYSTEM NOTIFICATION/i,
  /^<task-notification>/i,
  /^Caveat: The messages below were generated/i,
];

export function isHarnessInjected(text: string): boolean {
  const trimmed = text.trim();
  return HARNESS_INJECTED.some((p) => p.test(trimmed));
}

/**
 * A slash command (`/honcho`, `/compact`). dsh runs the commands it knows
 * without a model message, but the headless profile sends the text to the model,
 * and an unknown command reaches it too. A message that opens with an absolute
 * path (`/tmp is full`) is text, so a name that exists at the filesystem root
 * does not count.
 */
export function isSlashCommand(text: string): boolean {
  const name = /^\/([\w:-]+)(?:\s|$)/.exec(text.trim())?.[1];
  if (!name) return false;
  return name.includes(":") || !existsSync(`/${name}`);
}

/**
 * Split text longer than `max` into `[Part i/N]` chunks, preferring a newline,
 * then a space, as the break. Nothing is dropped.
 */
export function chunkContent(content: string, max: number = MAX_MESSAGE_CHARS): string[] {
  if (content.length <= max) return [content];
  const chunks: string[] = [];
  let remaining = content;
  while (remaining.length > 0) {
    if (remaining.length <= max) {
      chunks.push(remaining);
      break;
    }
    let split = remaining.lastIndexOf("\n", max);
    if (split < max * 0.25) split = remaining.lastIndexOf(" ", max);
    if (split < max * 0.25) split = max;
    chunks.push(remaining.slice(0, split));
    // No trim: the parts must join back to the exact text, whitespace included.
    remaining = remaining.slice(split);
  }
  return chunks.map((chunk, i) => `[Part ${i + 1}/${chunks.length}] ${chunk}`);
}

/**
 * Pure: durable events → messages worth sending.
 *
 * The `source.kind === "user"` check is the load-bearing line. dsh commits
 * runtime-context snapshots, `agent.inject()` context, and compaction summaries
 * as durable `user/message` events with `source.kind === "plugin"`
 * (`packages/core/agent-loop/src/runtime-context.ts:73`). Without this filter we
 * would upload Honcho's own injected memory back into Honcho — a closed loop
 * that degrades the representation.
 *
 * The one other source kept is the parent agent's message to its subagent, which
 * is that session's user turn. Relays from any other agent stay out.
 */
export function selectMessages(events: readonly LogEvent[], header?: SessionHeaderLike): CapturedMessage[] {
  const parent = header?.parentSession;
  const tag: SubagentMetadata | undefined = isSubagent(header)
    ? { subagent: true, ...(parent ? { parent_session_id: parent } : {}) }
    : undefined;

  const out: CapturedMessage[] = [];
  const push = (role: CapturedMessage["role"], text: string, metadata = tag) => {
    for (const content of chunkContent(redactSecrets(text))) {
      out.push({ role, content, ...(metadata ? { metadata } : {}) });
    }
  };

  for (const event of events) {
    if (!event?.data) continue;

    if (event.type === "user/message") {
      const message = event.data as { content?: unknown; source?: { kind?: string; senderSessionId?: string } };
      const { kind, senderSessionId } = message.source ?? {};
      const handoff = !!tag && !!parent && kind === "agent-message" && senderSessionId === parent;
      if (kind !== "user" && !handoff) continue;
      const text = extractText(message.content);
      if (!text.trim() || isHarnessInjected(text) || isSlashCommand(text)) continue;
      push("user", text, handoff ? { ...tag, handoff: true } : tag);
      continue;
    }

    if (event.type === "assistant/message") {
      const envelope = event.data as { message?: { content?: unknown } };
      const text = extractText(envelope.message?.content);
      if (text.trim()) push("assistant", text);
    }
  }
  return out;
}

// ── cursor persistence ─────────────────────────────────────────────────────

/**
 * Keyed by **dsh session id**. Each dsh session's event log is independent and
 * starts at zero, so the dsh session id is the only key under which "number of
 * events already uploaded" means anything.
 */
interface CursorEntry {
  count: number;
  /** Epoch ms of the last write, for pruning. */
  at: number;
  /** The Honcho session was created with its scopes. Scopes are attached once:
   *  attaching them to a session that already has messages queues a backfill. */
  scoped?: boolean;
}

type CursorFile = Record<string, CursorEntry>;

/** Background flush delay; `agent/turn-stopping` flushes at once. */
const DEBOUNCE_MS = 3_000;

/** Drop entries untouched for this long; a finished session never resumes. */
const CURSOR_TTL_MS = 14 * 24 * 60 * 60 * 1000;

export function readCursors(path: string): CursorFile {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf-8"));
    if (!parsed || typeof parsed !== "object") return {};
    const out: CursorFile = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      // Tolerate the pre-TTL shape (a bare number) rather than losing the cursor
      // and re-uploading a session's whole history.
      if (typeof value === "number") out[key] = { count: value, at: Date.now() };
      else if (value && typeof value === "object" && typeof (value as CursorEntry).count === "number") {
        out[key] = value as CursorEntry;
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function readCursor(dshSessionId: string, path: string): number {
  return readCursors(path)[dshSessionId]?.count ?? 0;
}

/** Synchronous read-modify-write, so two updates in one process cannot interleave. */
function updateCursor(dshSessionId: string, path: string, patch: (entry: CursorEntry) => CursorEntry): void {
  try {
    const cursors = readCursors(path);
    cursors[dshSessionId] = { ...patch(cursors[dshSessionId] ?? { count: 0, at: 0 }), at: Date.now() };
    const cutoff = Date.now() - CURSOR_TTL_MS;
    for (const [key, entry] of Object.entries(cursors)) {
      if (key !== dshSessionId && entry.at < cutoff) delete cursors[key];
    }
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(cursors, null, 2), { mode: 0o600 });
  } catch {
    // A cursor we cannot persist means the next process re-sends this slice.
    // Honcho dedupes on its side; losing the turn would be worse.
  }
}

export function writeCursor(dshSessionId: string, count: number, path: string): void {
  updateCursor(dshSessionId, path, (entry) => ({ ...entry, count }));
}

export function isScoped(dshSessionId: string, path: string): boolean {
  return readCursors(path)[dshSessionId]?.scoped === true;
}

export function markScoped(dshSessionId: string, path: string): void {
  updateCursor(dshSessionId, path, (entry) => ({ ...entry, scoped: true }));
}

// ── the capture loop ───────────────────────────────────────────────────────

/** The parts of dsh's session header capture reads. */
export interface SessionHeaderLike {
  cwd?: string;
  /** `'subagent'` for a child session the parent agent drives. */
  origin?: string;
  /** The creating session's id. Side and rewind sessions have one too, so it does not mark a subagent. */
  parentSession?: string;
  delegationDepth?: number;
}

/** A subagent session: its "user" turns are the parent agent's prompts. */
export function isSubagent(header: SessionHeaderLike | undefined): boolean {
  return header?.origin === "subagent" || (header?.delegationDepth ?? 0) > 0;
}

export interface CaptureDeps {
  /** `ctx.sessionQuery.readSession`. */
  readSession(sessionId: string): Promise<{
    session?: SessionHeaderLike;
    inheritedEventCount?: number;
    events?: readonly LogEvent[];
  }>;
  /** Upload to this dsh session's Honcho session. Must throw on failure so the cursor does not advance. */
  upload(dshSessionId: string, cwd: string | undefined, messages: CapturedMessage[]): Promise<void>;
  /** The cursor file. */
  cursorFile: string;
  onError?(message: string): void;
}

export interface Capture {
  schedule(sessionId: string): void;
  flush(sessionId: string): Promise<void>;
  /** Rejects if any session's upload failed, so `/honcho flush` can report it. */
  flushAll(): Promise<void>;
  /** Flush everything outstanding, then stop. Await this from the plugin's
   *  `ctx.effect` disposer — async disposers ARE awaited on unload, and that is
   *  the only awaited teardown dsh gives us (`session/flush` is not one). */
  dispose(): Promise<void>;
  /** Timestamp of the last successful upload, for `/honcho` status. */
  lastFlushedAt(): number | undefined;
  /** Last upload error; cleared on the next success. */
  lastError(): string | undefined;
  /** Why uploads are paused, in Honcho's words, when the account is out of credits. */
  paused(): string | undefined;
  pending(): number;
}

export function createCapture(deps: CaptureDeps): Capture {
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const inflight = new Map<string, Promise<void>>();
  const known = new Set<string>();
  let lastFlushed: number | undefined;
  let lastError: string | undefined;
  let paused: string | undefined;
  /** Monotonic, so `flushAll` can tell whether this call failed. */
  let failures = 0;
  let pendingCount = 0;
  let disposed = false;
  /** Set when teardown starts: dsh 0.2.2 closes a session before plugin disposers run. */
  let disposing = false;

  async function run(sessionId: string): Promise<void> {
    if (disposed) return;

    let snapshot: Awaited<ReturnType<typeof deps.readSession>>;
    try {
      snapshot = await deps.readSession(sessionId);
    } catch (e) {
      // At teardown a session dsh already closed cannot be read. Its turns were
      // flushed at `agent/turn-stopping`, so this is not a lost upload.
      if (disposing) return;
      throw e;
    }
    const events = snapshot.events ?? [];

    // A fork's inherited prefix already went to its parent's Honcho session.
    const sent = Math.max(readCursor(sessionId, deps.cursorFile), snapshot.inheritedEventCount ?? 0);
    if (events.length <= sent) return;

    const messages = selectMessages(events.slice(sent), snapshot.session);
    pendingCount = messages.length;

    if (messages.length > 0) {
      // Throws on failure → cursor stays put → the slice retries next flush.
      await deps.upload(sessionId, snapshot.session?.cwd, messages);
      lastFlushed = Date.now();
      lastError = undefined;
      paused = undefined;
    }
    writeCursor(sessionId, events.length, deps.cursorFile);
    pendingCount = 0;
  }

  function guarded(sessionId: string): Promise<void> {
    // One flush per session at a time; a second request waits for the first so
    // two uploads can never race the same cursor.
    const existing = inflight.get(sessionId);
    const next = (existing ?? Promise.resolve())
      .catch(() => {})
      .then(() => run(sessionId))
      .catch((e: unknown) => {
        lastError = describeError(e);
        // Only a finished upload ends a pause, not some other failure.
        paused = outOfCredits(e) ?? paused;
        failures += 1;
        deps.onError?.(lastError);
      })
      .finally(() => {
        if (inflight.get(sessionId) === next) inflight.delete(sessionId);
      });
    inflight.set(sessionId, next);
    return next;
  }

  return {
    schedule(sessionId) {
      if (disposed) return;
      known.add(sessionId);
      const existing = timers.get(sessionId);
      if (existing) clearTimeout(existing);
      timers.set(
        sessionId,
        setTimeout(() => {
          timers.delete(sessionId);
          void guarded(sessionId);
        }, DEBOUNCE_MS),
      );
    },
    flush(sessionId) {
      const timer = timers.get(sessionId);
      if (timer) {
        clearTimeout(timer);
        timers.delete(sessionId);
      }
      known.add(sessionId);
      return guarded(sessionId);
    },
    async flushAll() {
      const before = failures;
      await Promise.all([...known].map((id) => this.flush(id)));
      if (failures > before) throw new Error(lastError ?? "upload failed");
    },
    async dispose() {
      // Order matters: stop new debounced work, drain what is outstanding, and
      // only then latch `disposed` — latching first would make every drained
      // run return early and silently drop the final turn.
      disposing = true;
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
      // Already reported via onError; teardown must not throw.
      await this.flushAll().catch(() => {});
      await Promise.all([...inflight.values()].map((p) => p.catch(() => {})));
      disposed = true;
    },
    lastFlushedAt: () => lastFlushed,
    lastError: () => lastError,
    paused: () => paused,
    pending: () => pendingCount,
  };
}
