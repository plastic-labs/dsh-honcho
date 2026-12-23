# Architecture

How `dsh-honcho` is built, and why each piece is where it is. For usage, see the
[README](README.md).

Verified against DeepSeek Harness `0.1.2-alpha.3`, `@deepseek-ai/cordis` `4.0.2`, and
`@honcho-ai/sdk` `2.4.0`. Claims below carry `file:line` where they were checked against source. Since 0.1.4
the plugin typechecks against dsh `0.2.1-rc.2` and has been run on `0.1.2-rc.1` through `0.2.2-rc.1`, but the
`file:line` references still point at `0.1.2-alpha.3` and may have drifted. The Honcho side is
`@honcho-ai/sdk` `2.8.0` and `@honcho-ai/harness-plugin-core` `0.2.0` (config schema v2).

---

## Shape: a native Cordis plugin

dsh is "everything is a plugin" on [Cordis](https://github.com/cordiverse/cordis). This is an ordinary plugin
exporting `apply(ctx, config)`, distributed as a bundle (`dsh.bundle` in `package.json` pointing at
`cordis.patch.yml`).

dsh also ships `@deepseek-ai/dsh-hooks-claude-code`, which can run an existing Claude Code `hooks.json` against
its extension points. Pointing that at `claude-honcho`'s hooks would have been the zero-code option, and it was
rejected: **23 of Claude Code's 30 hook events are unsupported**, including `PreCompact` and `SessionEnd`; only
shell-form command handlers run, one process per hook per event; one process-level `configPath` is read once at
startup; and `SessionStart` runs detached, so "context can miss the first request". Its own README calls it "a
compatibility adapter, not a power tool… bespoke behavior belongs in a native plugin on the same extension
points." (`packages/hooks/hooks-claude-code/README.md`)

---

## Extension points

Each behavior is a listener on one documented seam.

| Behavior | Seam | Mode | Note |
|---|---|---|---|
| Directives | `ctx.systemPrompt.section` | — | Static; sits in the cached prompt prefix. |
| Peer card, once per session | `agent/pre-step` | waterfall | Awaited, bounded. The only seam that runs before the first model request. Skipped on later turns, on resume, and for subagents. |
| Out-of-credits notice | `agent/pre-step` | waterfall | One message to the model when uploads pause (402) and one when they are back, asking it to tell the user. Skipped for subagents. |
| Background dialectic | `agent/pre-step` | waterfall | On the 1st step of a session and every 5th. Awaited on the first step only, inside the same bound; never on later steps. Skipped for subagents. |
| Capture user turns | `session/event` → `user/message` | emit | Filtered on `source.kind`, harness-injected text and slash commands — see below. |
| Capture assistant turns | `session/event` → `assistant/message` | emit | Envelope is `{ turn, step, message }`. |
| Flush before context loss | `session/event` → `compaction/start` | emit | The lock brackets the whole operation. |
| Flush at the turn boundary | `agent/turn-stopping` | serial | Awaited before the boundary commits. |
| Final flush | `ctx.effect` disposer | — | See "Teardown". |
| Tools | `ctx.tools.register` | — | Two; see "Tools". |
| `/honcho` | `ctx.commands.register` | — | Executes without creating a model message. Registered even without a credential: it is how you sign in. |
| Skill | `skill-filesystem` `customSkillDirs` | — | Zero code; a config row. |

`inject = ["tools", "systemPrompt"]` are hard requirements. `sessionQuery` and `commands` are injected where they
are used, because each is an abstract seam that a deployment may not have mounted — a missing one degrades that
feature instead of refusing to load the plugin.

### Teardown

There is exactly one awaited teardown, and it is the `ctx.effect` disposer. `session/flush` is **not** a
session-end signal — it is an ad-hoc durability checkpoint that fires only when someone calls
`SessionStore.flush()`, which compaction, ACP, and the headless bundle do but the interactive path does not
(`packages/bundle/headless/src/index.ts:199`). `session/disposed` and `agent/disposed` are emit, so nothing
awaits them (`packages/core/session/src/index.ts:62`). Async disposers *are* awaited on unload
(`docs/cordis-api/fiber.md:301`), so that is where the final flush lives.

---

## Injection

Directives, the user's peer card (fetched once, at session start) and the background dialectic's latest answer.
No `session.context()` call at all, and no refresh. Everything else is recalled on demand through `honcho_chat`.

**Background dialectic** — unchanged from 0.1.x's defaults, which are now fixed: `userPeer.chat()` (the user's own
view, no `target`) in the current session, with a standing question about the user, at `low`, the answer capped at
600 characters. It runs on the 1st `agent/pre-step` of a session and every 5th after that (6th, 11th, …), at most
one in flight per session. The first is awaited together with the peer card inside the 5-second bound; later ones
are not awaited, and their answer re-renders the memory block from what is already fetched.

**Directives** — a `ctx.systemPrompt.section()`. Constant for the process, so it sits in the cached prompt
prefix at no recurring cost. They steer the model to `honcho_chat`, since nothing else brings memory in.

**Peer card** — `userPeer.getCard()`, fetched in the first `agent/pre-step` of a session and rendered with the
session's scope names into a `<honcho-memory>` block. Stored card text is fenced (`<` of a stored
`</honcho-memory>` becomes `&lt;`) so it cannot close the block early.

### Turn 1

`agent/created` is `emit`, so it is not awaited, and an async fetch started there can resolve after turn 1's
`pre-step` has claimed its batch. `agent/pre-step` is a waterfall and therefore awaited, so the fetch happens
there, bounded at **5 seconds**.

A context registered during pre-step does not reach the request it was registered for (verified against a live
harness), so the block goes two ways: appended to the first request as a message with its own `honcho` source
kind, which also keeps it in the session's history, and registered with `ctx.systemPrompt.context()` so it
survives compaction. The registration uses `interpolate: false`, because memory can contain `{{…}}` (a GitHub
Actions expression) that dsh would otherwise resolve as a prompt variable.

A session whose cursor shows it already sent messages is a resume: its history already has the block, so no
fetch happens. In the headless profile, where every `--session-id` turn is a new process, a resumed turn makes
no Honcho call before its first request.

A composition can drop runtime context entirely — `ctx.systemPrompt.suppressRuntimeContext()` scope-wide, or
`includeRuntimeContext: false` on the system-prompt plugin — so a `system-prompt/assemble` listener checks
whether the block survived into a real assembly and warns once if it did not.

Section and context orders are plain numbers rather than `getSectionOrder`/`getContextOrder`, which do not
exist in every supported dsh version. The directives section sits at 650, between the harness's `TEAM_POLICY`
(600) and `PTC_ONLY` (800) — 500 would collide with `PLAN_POLICY`. Runtime contexts are centrally allocated
only up to 120, so memory at 500 sorts last among them.

---

## Capture

```
session/event ─┬─ user/message      ─▶ source filter ─▶ redact ─▶ cursor
               ├─ assistant/message ─▶ redact ─▶ cursor
               └─ compaction/start  ─▶ flush now
agent/turn-stopping                 ─▶ flush
effect disposer (awaited)           ─▶ flush
```

### The source filter

dsh commits runtime-context snapshots, `agent.inject()` context, and compaction summary replacements as durable
`user/message` events carrying `source: { kind: 'plugin', … }`
(`packages/core/agent-loop/src/runtime-context.ts:73`). A naive `user/message` subscription therefore **uploads
Honcho's own injected memory back into Honcho**, a closed loop that degrades the representation every turn.

Capture filters on `source.kind === "user"` (`packages/llm/llm/src/message.ts:102-107`), plus the parent's
hand-off in a subagent session (see Subagents), then additionally
drops harness-injected prompts — system reminders, task notifications, command envelopes — or every wake-up
lands in memory as something the user said. Slash commands are dropped too: dsh runs the commands it knows
without a model message, but the headless profile and an unknown command send the text to the model. A message
that opens with an existing root path (`/tmp is full`) is text, not a command.

Text is redacted, then split: a message over 24,000 characters becomes `[Part i/N]` messages, broken at a
newline or space where one is near. Nothing is truncated. Tool activity is never captured.

### Cursor, not queue

dsh already owns a durable, replayable session log, and `ctx.sessionQuery.readSession(id)` returns it
(`packages/session-query/session-query/src/index.ts:165`). So there is no message queue: there is a **cursor**,
an event count persisted to `~/.honcho/dsh/cursors.json` and advanced only after a successful upload. Each
flush re-derives the unsent slice with `events.slice(sent)`.

**The cursor is keyed by dsh session id.** Each dsh session's event log is independent and starts at zero, so
the dsh session id is the only key under which "events already uploaded" means anything. (Before 0.2.0 many dsh
sessions shared one Honcho session, and a cursor keyed by the Honcho name compared one run's events against
another's high-water mark.) A fork starts at its `inheritedEventCount`: the inherited prefix already went to
the parent's Honcho session. Entries are pruned after 14 days, and the older bare-number file shape is still
read so an upgrade does not re-upload a session's whole history. The entry also records that the Honcho session
was created with its scopes (`scoped`), so scopes are attached exactly once.

Retry across network failure, crash durability, and torn-write tolerance all fall out of that, with no queue
format to own. A failed upload leaves the cursor where it was, so the slice retries on the next flush.

`ctx.sessionQuery` is an abstract seam (`docs/subsystems/session-query.md:369`) and may be absent; capture is
then disabled and injection and tools continue.

### Redaction

Every captured message is scrubbed before upload, using the rules ported from `claude-honcho/src/redact.ts`
and extended since. A coding harness holds whatever is on screen — pasted keys, `.env`
contents, customer data — so capture without scrubbing is an exfiltration path, and the two ship together.
The rules are regexes and therefore best-effort. They cover labeled secrets (`NAME=value`, `"name": "value"`,
`name: value`), private key blocks, JWTs, cookies, and the common vendor token shapes. A bare 40-character
AWS secret is not matched: it is indistinguishable from a git hash or any other base64 string.

### Subagents

Global `session/event` listeners see subagent sessions too; scope filtering narrows only agent-scoped listeners
(`packages/core/session/src/index.ts:74`). A subagent session (`header.origin === "subagent"` or a
`delegationDepth` above zero) is captured into its own Honcho session but never injected into.

Its "user" turns are the parent agent's prompts, not the user's. They arrive as `user/message` events with
`source.kind === "agent-message"` and the parent's id in `source.senderSessionId`. Peers are the same as in any
session (user turns on the user peer, replies on the AI peer), so metadata tells them apart: every message has
`subagent: true` and `parent_session_id` (`header.parentSession`, also the parent's Honcho session name), and the
parent's prompts also have `handoff: true`. Agent messages from anyone else, such as a child's result relayed to
its parent, and `subagent-settled` notices are not saved. `parentSession` alone does not mark a subagent: side
and rewind sessions set it too, and their messages get no metadata.

---

## Configuration

`~/.honcho/config.json` through `@honcho-ai/harness-plugin-core` 0.2.0 (config schema v2). The plugin reads one
block, `hosts.<host>` (`dsh` unless the cordis row says otherwise), and nothing else in the file. Its settings
are `apiKey` or `oauth`, `peerName`, `workspace`, `aiPeer` and `baseUrl`; everything else is fixed. Resolution:

```
HONCHO_* env (HONCHO_API_KEY, HONCHO_PEER_NAME, HONCHO_WORKSPACE, HONCHO_AI_PEER, HONCHO_BASE_URL)
  ▶ hosts.<host>
  ▶ defaults: workspace "dsh", aiPeer = the host key, peerName = $USER, baseUrl = Honcho cloud
```

Credentials come from core's `pickCredential` at startup and `ensureFreshCredential` before every batch of
requests: `HONCHO_API_KEY`, then a live `oauth` grant (cloud only), then `apiKey`. A refresh supersedes the
previous access token, so the gateway writes the new token onto its held SDK clients rather than caching one.
`/honcho login` runs the device flow with client id `dsh-honcho`, falling back to `honcho-cli` while cloud
answers `invalid_client` for it, and saves the grant to `hosts.<host>.oauth` only. The grant records the client
that issued it, and core refreshes with that client.

**Migration.** `apply()` is synchronous, so it reads the file as core's `hostMigration` will leave it — the
first run after an upgrade already sees a top-level `apiKey`, `peerName` or `baseUrl` — and then writes the
migration with `migrateHost` in the background. That copies those settings into the block, renames old keys
there, drops `DEAD_HOST_KEYS`, and marks the block `schemaVersion: 2`. It never touches the top level or another
host's block; `honcho doctor` removes those once every plugin reads its own block, and `checkConfig`'s warnings
are logged with a pointer to it until then.

The SDK builds its own `/v3` request paths, so a stored `/v3` suffix is stripped before the client is built.

The plugin's own `cordis.yml` schema carries plumbing only — `configPath` and `host`. 0.1.x's `apiKeyRef` and
`enabled` are gone: `HONCHO_API_KEY` is the env override, and turning the plugin off is `dsh plugin remove`.

### Sessions and scopes

One Honcho session per dsh session, named after the dsh session id (`session-<uuid>`), lowercased with anything
outside `[a-z0-9_-]` replaced. It is created on first upload, in one request, with both peers on Honcho's
default observation (each observes itself, neither the other). The first creation also attaches two scopes: the
git repository — the parent of `git rev-parse --git-common-dir`, so every worktree of a repo shares one scope;
the directory name outside git — and the short hostname. Attaching scopes to a session that already has messages
queues a backfill server-side, so they are attached once and never again, including after a resume or
compaction.

---

## Tools

Two. Every schema costs tokens on every request.

| Tool | Notes |
|---|---|
| `honcho_chat` | Dialectic, the recall tool. `query`; optional `scope` (a name or a list), `workspace: true` (workspace-wide `honcho.chat`), `reasoning_level` (`minimal`…`max`; omitted, Honcho's default). With neither `scope` nor `workspace`, the call is 0.1.x's: `userPeer.chat(query, { session })`, the user's own view in the current session, no `target`. With `scope`, `userPeer.chat(query, { scope, reasoningLevel })`, not tied to the session. Runs on a second SDK client with a 120 s timeout and no retries. |
| `honcho_search` | Workspace message search and a conclusion query in parallel. Conclusions are filtered to derived levels, `{ level: { in: ["deductive", "inductive", "contradiction"] } }` (`in`, because the endpoint 500s on `ne`). |

The model decides when to call them. `honcho_remember` is gone: every message is captured, and the Deriver
draws conclusions from them. The names keep the `honcho_` prefix because dsh's tool namespace is flat and shared
with every other plugin.

Tools are registered through `defineTool`, which handles strict JSON-Schema parameter shapes (`scope` is a
`oneOf` string or string array) and the content-block `render` contract that raw `ToolDefinition` registration
makes you hand-write.

---

## Telemetry

Every Honcho request carries three headers, so a workspace can tell which integration and which harness
version produced its data:

| Header | Value | Where dsh exposes it |
|---|---|---|
| `X-Honcho-Host` | `dsh/0.1.5-rc.1 (darwin)` | Nowhere, directly. dsh's CLI reads its own `package.json` only to answer `--version`, and passes nothing to the plugin context, the environment, or the session log. The version is read back off the installation instead: `@deepseek-ai/dsh/package.json`, resolvable because `healProfilesModuleFallback()` symlinks the installation closure into `$DSH_HOME/profiles/node_modules`, which is on a plugin's resolution path. `@deepseek-ai/dsh-session` (lockstep-versioned) is the fallback for a packaged executable, which writes ESM proxies and skips a package with no importable entry. |
| `X-Honcho-Plugin` | `dsh-honcho/0.1.2` | This package's own `package.json`, read lazily and guarded so a bad relative path cannot stop the plugin loading. |
| `X-Honcho-Agent-Model` | `deepseek/deepseek-chat` | Durable session events: `assistant/message` carries the provenance of what the model actually produced, `request/header` names the configured model one request earlier and on every mid-session switch. Absent until one of them has been seen, and absent again on a turn for a session that has not. |

The client is held across turns, so the model cannot be baked in at construction. `createGateway` takes an
identity accessor and updates `honcho.http.defaultHeaders` on every client access; the SDK reads that map per
request. Host and plugin are formatted once and memoized on resolution — not on a miss, since the version can
be unresolvable until dsh has booted. The model is the only value that moves, so it is written or **deleted**
rather than merged: core's merge cannot say "this session has not answered yet", and an omitted field would
strand the previous model on the held client. Model is tracked per dsh session, because global `session/event`
listeners see subagent sessions too and `agent/pre-step` is unscoped — the reported model belongs to the
session whose turn is being served.

The delete is defensive rather than a fix for an observed symptom: on dsh 0.1.5 it could not be provoked,
because `request/header` is appended *before dispatch* and so lands ahead of every Honcho call made during
that session's turn (VM, 2026-09-17, subagent on its own model).

Nothing reads these headers back, so a wrong value is invisible in normal operation. `/honcho` prints the
identity as a `client` line for exactly that reason.

The header formatting comes from `@honcho-ai/harness-plugin-core` and is re-exported through
`src/telemetry.ts`, so the plugin has one telemetry import and every integration sends byte-identical values.
Requires core **0.1.1 or newer**: 0.1.0 shipped raw TypeScript as its entry, which Node refuses to load from
`node_modules` (`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`) — a Node-hosted plugin cannot depend on it.
Config and credentials need 0.2.0.

---

## Layout

```
src/index.ts       seam wiring, and nothing else
src/config.ts      hosts.<host> resolution, migration and credentials, through harness-plugin-core
src/honcho.ts      SDK gateway: session creation with peers and scopes, uploads, card, chat, search
src/memory.ts      directives and the session-start block
src/capture.ts     source filter, chunking, cursor, debounce, flush
src/redact.ts      ported from claude-honcho
src/tools.ts       honcho_chat, honcho_search
src/commands.ts    /honcho, /honcho config, /honcho flush, /honcho login, /honcho peer
src/telemetry.ts   client identity headers: core's formatting, dsh's version and model sources
src/git.ts         repo and host scopes
src/log.ts         stderr plus ~/.honcho/dsh/honcho.log, capped at 256 KB
```

---

## Versions

Dependencies and devDependencies are pinned exactly, for two reasons. dsh states "THERE WILL BE
COMPATIBILITY-BREAKING CHANGES" (`README.md:13`). And the `@deepseek-ai/dsh-*` **`latest` dist-tag is stale** at
`0.0.1-rc.1` while real releases ship under `alpha` and `next`, so an unpinned install silently gets a
months-old placeholder.

The `@deepseek-ai/dsh-*` **peers are a floor**, `>=0.1.2-rc.1`, with no cap. From 0.1.7, dsh checks each of them
against the *running dsh version* before it installs or loads a plugin
(`semver.satisfies(..., { includePrerelease: true })` in `@deepseek-ai/dsh-app-boot`) and refuses on a mismatch.
Caps broke installs twice: exact pins on every prerelease, then 0.1.2's `<=0.2.0-rc.1` a day after release, while
the dsh-plugin.org hub installs into whichever rc the desktop build bundles. The cost of no cap: a dsh release that
breaks an API this plugin uses is no longer refused at install, it fails at runtime instead (0.1.7's removal of
`agent/session-start` crashed the first turn). So run the VM pass on each new dsh line and ship a fix release when
one breaks. Every dsh that checks peers is above the floor; it records the oldest version tested. From 0.2.1, an
`engines.dsh` field would replace the peer check entirely; it is not used, because older dsh ignores it. dsh does
not check `@deepseek-ai/cordis` or `@deepseek-ai/schemastery`, so those use tilde ranges.

`getSectionOrder`/`getContextOrder` exist in `0.1.2-alpha.3` but not `0.1.1-rc.2`. Plain order constants are
used instead — they work on every version and nothing competes for those slots.

`bunfig.toml` exempts `@deepseek-ai/*` and `@honcho-ai/*` from a machine-wide `minimumReleaseAge` gate, by
explicit name: wildcards are not supported, and a project bunfig **replaces** that key rather than merging it,
so a globally-exempted package has to be restated locally.
