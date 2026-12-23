# dsh-honcho

[![Listed on dsh-plugin.org](https://dsh-plugin.org/badges/listed.svg)](https://dsh-plugin.org/plugins/plastic-labs/dsh-honcho)

English | [中文](README.zh.md) | [Русский](README.ru.md)

Persistent memory for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness), powered by
[Honcho](https://honcho.dev).

`dsh` forgets everything when a session ends. This plugin gives it memory that doesn't: what you're building,
how you like to work, what you decided last week and why. It keeps its settings in `~/.honcho/config.json`, the
file the other Honcho integrations use, and pointing two of them at the same `workspace` gives them one shared
memory.

## Install

```sh
dsh plugin --profile <name> add @honcho-ai/dsh-honcho
```

Then give it a key and your name, in `~/.honcho/config.json`:

```json
{
  "hosts": {
    "dsh": { "apiKey": "hch-v3-...", "peerName": "your-name" }
  }
}
```

Get a key at [app.honcho.dev](https://app.honcho.dev). `HONCHO_API_KEY` in the environment works on its own and
overrides the file. Or sign in from the web UI with `/honcho login` instead of using a key.

## What it does

**Starts each session with your profile.** The first request of a new dsh session carries your Honcho peer
card, and the system prompt carries short directives on using memory. That is the only memory injected: nothing
is fetched or added on later turns.

**Saves every message.** User and assistant messages go to Honcho in the background and are flushed at turn
boundaries, before compaction, and on shutdown. Each dsh session gets its own Honcho session, named after the
dsh session id. Slash commands, harness-injected text and tool activity are not saved. A
message longer than 24,000 characters is split into `[Part i/N]` messages, never cut. Common secret formats are
redacted first (API keys and tokens, `password:`/`secret:` fields, private keys, JWTs, cookies, connection
strings, credential URLs). This is regex matching, so it is best-effort: an unusual format, or a bare
high-entropy string with no label, can still get through.

**Says when it is paused.** If your Honcho account runs out of credits, the agent tells you once, with the billing
link, and again when memory is back. The chat's messages are kept and sent then.

**Labels subagent sessions.** A subagent's session is saved as its own Honcho session. Every message in it has
`subagent: true` and `parent_session_id` in its metadata, and the parent agent's instructions, saved under your
peer, also have `handoff: true`, so you can tell them from what you typed. Subagents get no memory injected.

**Scopes each session to its repo and machine.** A new session joins two Honcho scopes: its git repository
(worktrees share the repository's scope; outside git, the directory name) and the machine's short hostname.

**Gives the model two tools:**

| Tool            | For                                                                                         |
| --------------- | ------------------------------------------------------------------------------------------- |
| `honcho_chat`   | Recall. A reasoned answer about you; `scope` limits it to one or more scopes, `workspace: true` asks about everyone in the workspace, `reasoning_level` (omit for Honcho's default) trades speed for depth. |
| `honcho_search` | Finding something specific that was said, plus the conclusions Honcho derived about you. Faster. |

The model decides when to call them; nothing calls them for it. Recall reads your own view of yourself, and
conclusion reads return only what Honcho derived (deductive, inductive, contradiction), not facts restated
from messages.

**`/honcho`** shows status and a link to the session in the Honcho dashboard. See Commands below.

## Configuration

The plugin reads one block of `~/.honcho/config.json`, `hosts.dsh`, and nothing else in the file. It has five
settings:

```jsonc
{
  "hosts": {
    "dsh": {
      "apiKey": "hch-v3-...",   // or "oauth", written by /honcho login. HONCHO_API_KEY overrides both
      "peerName": "your-name",  // you. Defaults to $USER; set it with /honcho peer
      "workspace": "dsh",       // default "dsh"
      "aiPeer": "dsh",          // default: the host key
      "baseUrl": "http://localhost:8000" // only for a self-hosted Honcho; omit for Honcho cloud
    }
  }
}
```

The file is strict JSON: the comments above are annotation only. `HONCHO_PEER_NAME`, `HONCHO_WORKSPACE`,
`HONCHO_AI_PEER` and `HONCHO_BASE_URL` override their settings. `HONCHO_CONFIG_PATH` points at another config
file; 0.1.x's `HONCHO_CONFIG_DIR` still works for this release, with a deprecation note in the log. Everything else is fixed behaviour, described
above. To turn the plugin off, remove it: `dsh plugin --profile <name> remove @honcho-ai/dsh-honcho`.

**Upgrading from 0.1.x.** On startup the plugin copies the key, server, workspace and peer 0.1.x used into
`hosts.dsh`, read the way 0.1.x read them (`auth.apiKey` or `apiKey`, a top-level `baseUrl` or `endpoint`; a
`${VAR}` key stays a reference), and removes the settings it no longer reads
(`observationMode`, `sessionStrategy`, `sessionPeerPrefix`, `sessionPrefix`, `sessions`, `injection`,
`capture`, `messageUpload`, `timeoutMs`, `enabled`). It never changes the top level or another plugin's block,
since other plugins may still read them; `honcho doctor` cleans those up, and the plugin logs a pointer to it
while they remain.

The plugin's own `cordis.yml` row carries plumbing only: `configPath` and `host`. Set `host` to run a
credential-isolated profile (`"dsh_work"`) against the same install.
An `apiKeyRef` left over from 0.1.x that names a variable other than `HONCHO_API_KEY` is moved once into
`hosts.dsh.apiKey` as `"${VAR}"`, which is expanded when read; after that `apiKeyRef` is ignored and can be removed.

### Sharing memory with other integrations

Each integration defaults to its own Honcho `workspace` — `dsh` here, `claude_code` for claude-honcho — and a
workspace is the isolation boundary, so **by default they do not see each other's memory.** Point them at the
same `workspace`, with the same `peerName`, to merge them:

```jsonc
"hosts": {
  "dsh":         { "workspace": "shared", "peerName": "your-name" },
  "claude_code": { "workspace": "shared", "peerName": "your-name" }
}
```

## Commands

| Command              | Does                                                                                   |
| -------------------- | -------------------------------------------------------------------------------------- |
| `/honcho`            | Status: peer, workspace, session, scopes, credential, pending uploads, last sync       |
| `/honcho config`     | Resolved settings, the file they came from, and any problems `honcho doctor` would fix |
| `/honcho flush`      | Sync now                                                                               |
| `/honcho login`      | Sign in to Honcho cloud in the browser; the grant is saved to `hosts.dsh.oauth`        |
| `/honcho peer [name]`| Show your peer name and the one other Honcho plugins use, or save a new one           |

The headless profile sends `/honcho` to the model as text, so the commands work in the web UI. The plugin logs
to stderr and to `~/.honcho/dsh/honcho.log`, which is capped at 256 KB.

## Requirements

- Node `^22.19.0 || >=24.0.0`
- A running `dsh`, `0.1.2-rc.1` or later (typechecked against `0.2.1-rc.2`; tested on `0.1.2-rc.1` through `0.2.2-rc.1`)
- A Honcho API key or `/honcho login` sign-in, or a self-hosted Honcho at `baseUrl`

## Development

```sh
bun install
bun test
bun run typecheck
bun run build
```

See [ARCHITECTURE.md](ARCHITECTURE.md) for the design and the reasoning behind each extension point.

### Releases

Maintainers cut releases from the `Release` workflow, which takes the version as a dispatch input:

```bash
gh workflow run release.yml -f version=0.3.0
```

The workflow runs the typecheck and tests, stamps the version into `package.json`, and stages it on npm through trusted publishing. No npm token is stored anywhere, and nothing in the repo needs a version bump. A staged version is not installable until a maintainer approves it with 2FA:

1. Wait for npm's malware scan to finish, then approve the staged version in the package's Staged Packages tab on npmjs.com, or run `npm stage list` and `npm stage approve <id>`.
2. Publish the draft GitHub Release `v0.3.0` that the workflow created. This creates the tag on the commit that was staged.

If the stage is rejected, delete the draft release. Prerelease versions (`0.3.0-rc.1`) stage under the `next` dist-tag. Re-dispatching a version that is already on npm only fills in a missing draft release. Release notes come from the version's section in `CHANGELOG.md`.

## Credit

[**dsh-honcho-sync**](https://github.com/nanpaidashi/dsh-honcho-sync) by
[@nanpaidashi](https://github.com/nanpaidashi) (MIT) inspired the initial design of this plugin

The `~/.honcho/config.json` contract and `src/redact.ts` come from the sibling Honcho integrations — [claude-honcho](https://github.com/plastic-labs/claude-honcho),
[codex-honcho](https://github.com/plastic-labs/codex-honcho), and their relatives.

[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) is MIT-licensed, and its
[Cordis](https://github.com/cordiverse/cordis) plugin model is what made a native integration worth writing
instead of a hook bridge.

## License

MIT
