/**
 * Model-facing Honcho tools: `honcho_chat` for recall, `honcho_search` for
 * literal lookup. Every schema costs tokens on every request, so there are two.
 *
 * These go through `defineTool`, NOT a raw `ToolDefinition`. The two accept
 * different shapes: `defineTool` takes a per-property DSL that it compiles into
 * an implicit object root, while `ctx.tools.register()` on its own expects
 * finished JSON Schema. Handing the DSL straight to `register()` produces a
 * schema with no `properties`, so the model can call the tool but cannot pass
 * it anything — every call arrives with empty arguments.
 */

import { defineTool, type ToolDefinition, type ToolRunContext } from "@deepseek-ai/dsh-tools";
import { describeError } from "./errors.js";
import { sanitizeScope } from "./git.js";
import { REASONING_LEVELS, type ChatOptions, type ReasoningLevel } from "./honcho.js";
import { escapeFence } from "./memory.js";

/** The Honcho calls these tools make. */
export interface ToolGateway {
  chat(query: string, options: ChatOptions): Promise<string>;
  searchMessages(query: string, limit: number): Promise<string[]>;
  searchConclusions(query: string, limit: number): Promise<string[]>;
}

/**
 * Canonical output: one text field the renderer surfaces. A fresh object per
 * tool so each `defineTool` call infers its own arg type; `additionalProperties`
 * is required on an object value schema.
 */
function textOutput() {
  return {
    schema: {
      type: "object",
      // Required-ness is per-property here; the value schema DSL rejects a
      // top-level `required` array (typecheck accepts it, the runtime does not).
      properties: { text: { type: "string", required: true } },
      additionalProperties: false,
    },
    // dsh requires an ARRAY of content blocks here; a bare string fails at
    // runtime with "content is not iterable".
    render: (_args: unknown, value: { text: string }) => [{ type: "text" as const, text: value.text }],
  } as const;
}

/** The dsh session running a tool, if it has one. */
function currentSession(exec: ToolRunContext | undefined): { dshSessionId: string; cwd: string | undefined } | undefined {
  const session = (exec?.agent as { session?: { id?: string; header?: { cwd?: string } } } | undefined)?.session;
  return session?.id ? { dshSessionId: session.id, cwd: session.header?.cwd } : undefined;
}

/**
 * One scope name or several, cleaned up the way sessions join them (so `My Repo`
 * matches the `my-repo` scope); blanks dropped; undefined when none remain.
 */
export function parseScope(value: unknown): string | string[] | undefined {
  const names = (Array.isArray(value) ? value : [value])
    .filter((v): v is string => typeof v === "string" && v.trim() !== "")
    .map((v) => sanitizeScope(v.trim()))
    .filter((v) => /[a-z0-9]/.test(v));
  if (names.length === 0) return undefined;
  return names.length === 1 ? names[0] : names;
}

export function createTools(honcho: ToolGateway): ToolDefinition[] {
  return [
    defineTool({
      name: "honcho_chat",
      description:
        "Ask Honcho a question and get a reasoned answer from memory. By default it answers about the user " +
        "from everything Honcho knows about them. Pass `scope` to answer only from the sessions in one or more " +
        "scopes (each dsh session is in a scope for its git repository and one for its machine). Pass " +
        "`workspace: true` to ask about the whole workspace — every peer, not just the user. Slow: seconds at " +
        "`low`, a minute or more at `max`.",
      parameters: {
        query: { type: "string", required: true, description: "Natural language question." },
        scope: {
          oneOf: [{ type: "string" }, { type: "array", items: { type: "string" } }],
          description: "Scope name, or several, to limit the answer to (e.g. a repository or machine name).",
        },
        workspace: {
          type: "boolean",
          description: "Ask across the whole workspace instead of about the user. Combine with `scope` to limit it.",
        },
        reasoning_level: {
          type: "string",
          enum: REASONING_LEVELS,
          description:
            "Reasoning budget. 'low' for simple lookups, 'medium' for general questions, 'high'/'max' for " +
            "complex reasoning. Omit for Honcho's default.",
        },
      },
      output: textOutput(),
      async execute(args, exec) {
        const query = args.query.trim();
        if (!query) return { text: "Question was empty." };
        const scope = parseScope(args.scope);
        const workspace = args.workspace === true;
        const reasoningLevel = REASONING_LEVELS.includes(args.reasoning_level as ReasoningLevel)
          ? (args.reasoning_level as ReasoningLevel)
          : undefined;
        // With no scope or workspace, the question is the one 0.1.x asked: the
        // user's own view, in this session, at Honcho's default reasoning.
        const session = scope || workspace ? undefined : currentSession(exec);
        try {
          const answer = await honcho.chat(query, {
            ...(scope ? { scope } : {}),
            workspace,
            ...(session ? { session } : {}),
            ...(reasoningLevel ? { reasoningLevel } : {}),
          });
          return { text: escapeFence(answer.trim()) || "Honcho has nothing relevant on that yet." };
        } catch (e) {
          return { text: `Honcho could not answer: ${describeError(e)}` };
        }
      },
    }),

    defineTool({
      name: "honcho_search",
      description:
        "Search what was said in past sessions, and the conclusions Honcho derived about the user. Faster than " +
        "`honcho_chat`; use it to find something specific rather than to ask a question of judgment.",
      parameters: {
        query: { type: "string", required: true, description: "What to search for." },
        limit: { type: "number", description: "Results per source (default 5, max 10)." },
      },
      output: textOutput(),
      async execute(args) {
        const query = args.query.trim();
        if (!query) return { text: "Search query was empty." };
        const limit = Math.min(Math.max(args.limit ?? 5, 1), 10);
        // Both layers, in parallel. Messages alone miss everything the Deriver
        // and Dreamer inferred; conclusions alone miss what was actually said.
        const [messages, conclusions] = await Promise.all([
          honcho.searchMessages(query, limit).catch((e: unknown) => [`[message search failed: ${describeError(e)}]`]),
          honcho.searchConclusions(query, limit).catch((e: unknown) => [`[conclusion search failed: ${describeError(e)}]`]),
        ]);
        const lines = [...messages, ...conclusions].map(escapeFence);
        return { text: lines.length ? lines.join("\n") : "No results in messages or conclusions." };
      },
    }),
  ];
}
