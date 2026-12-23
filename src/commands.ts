/**
 * `/honcho` — human commands, executed against the agent without creating a
 * model message.
 *
 * `last sync` is not decoration: capture is fire-and-forget, so a Honcho outage
 * otherwise looks exactly like a working plugin. This is where it becomes visible.
 */

import type { CommandResult } from "@deepseek-ai/dsh-commands/types";
import { isCloud, pollForToken, readConfigFile, saveGrant, saveHost, suggestPeerName } from "@honcho-ai/harness-plugin-core";

import { describeAuth, refreshCredential, requestDevice, sessionName, sessionUrl, type ResolvedConfig } from "./config.js";
import { dshHonchoReader } from "./legacy.js";
import { describeError } from "./errors.js";
import { hostHeaderValue, pluginHeaderValue, type TelemetryIdentity } from "./telemetry.js";
import type { Capture } from "./capture.js";
import type { Log } from "./log.js";

// dsh's registry rejects results without a `kind` discriminator.
const ok = (text: string): CommandResult => ({ kind: "success", text });
const fail = (text: string): CommandResult => ({ kind: "error", text });

export interface CommandDeps {
  /** A getter, not a value: capture is wired inside a `ctx.inject` on the
   *  `sessionQuery` seam, so it can appear or disappear after this command is
   *  registered. Undefined when there is no credential. */
  capture(): Capture | undefined;
  sessionOf(agent: unknown): { id?: string; cwd?: string };
  /** Scopes the session joined, or would join. */
  scopesFor(cwd: string | undefined): string[];
  /** Timestamp of the last peer-card fetch, and its error if it failed. */
  lastCardAt(): number | undefined;
  lastCardError(): string | undefined;
  /** The identity every Honcho request is carrying right now. */
  telemetry(): TelemetryIdentity;
  log: Log;
}

function ago(at: number | undefined): string {
  if (!at) return "never";
  const seconds = Math.round((Date.now() - at) / 1000);
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.round(seconds / 60)}m ago`;
  return `${Math.round(seconds / 3600)}h ago`;
}

/** The three telemetry header values, as one line; `?` for what is not known. */
function clientIdentity(identity: TelemetryIdentity): string {
  const parts = [hostHeaderValue(identity) ?? "?", pluginHeaderValue(identity) ?? "?"];
  if (identity.model) parts.push(identity.model);
  return parts.join(" · ");
}

export interface CommandDefinition {
  name: string;
  description: string;
  input: { hint: string };
  handler(invocation: { agent: unknown; rawInput?: string }): Promise<CommandResult>;
}

export function createCommand(config: ResolvedConfig, deps: CommandDeps): CommandDefinition {
  /** One device sign-in at a time. */
  let signingIn = false;

  async function login(): Promise<CommandResult> {
    if (!isCloud(config.baseUrl)) {
      return fail(`Sign-in is for Honcho cloud. For ${config.baseUrl}, set apiKey in hosts.${config.host} of ${config.path}.`);
    }
    if (signingIn) return fail("A sign-in is already waiting for approval.");
    let started;
    try {
      started = await requestDevice();
    } catch (e) {
      return fail(`Could not start sign-in: ${describeError(e)}`);
    }
    const { device, clientId } = started;
    signingIn = true;
    // The command returns now; the approval lands in the background, in this
    // host's block only, and records `clientId` for its refreshes.
    void pollForToken(device, { clientId })
      .then(async (tokens) => {
        await saveGrant(config.path, config.host, tokens);
        const live = Boolean(deps.capture());
        await refreshCredential(config);
        deps.log(live ? "signed in to Honcho." : "signed in to Honcho. Restart dsh to turn memory on.");
      })
      .catch((e: unknown) => deps.log(`sign-in failed: ${describeError(e)}`))
      .finally(() => {
        signingIn = false;
      });
    return ok(
      `Open ${device.verificationUriComplete} and confirm the code ${device.userCode}.\n` +
        `The sign-in is saved to hosts.${config.host} when you approve it.`,
    );
  }

  async function peer(name: string): Promise<CommandResult> {
    if (!name) {
      const suggested = suggestPeerName(readConfigFile(config.env), config.env);
      const source = config.peerNameSet ? `hosts.${config.host}` : "$USER, not set";
      return ok(
        `peerName is "${config.peerName}" (${source}). Suggested: "${suggested}".\n` +
          "Set it with `/honcho peer <name>`: the name Honcho knows you by, the same in every Honcho plugin.",
      );
    }
    if (!/^[A-Za-z0-9_-]+$/.test(name)) return fail("A peer name may only contain letters, numbers, `_` and `-`.");
    try {
      await saveHost(config.path, config.host, { peerName: name }, dshHonchoReader);
    } catch (e) {
      return fail(`Could not save: ${describeError(e)}`);
    }
    return ok(`Saved peerName "${name}" to hosts.${config.host}. Restart dsh to use it.`);
  }

  return {
    name: "honcho",
    description: "Honcho memory status. `config` shows settings, `flush` syncs now, `login` signs in, `peer` sets your name.",
    input: { hint: "config | flush | login | peer [name]" },
    async handler({ agent, rawInput }) {
      const [sub = "", ...rest] = (rawInput ?? "").trim().split(/\s+/);
      const { id, cwd } = deps.sessionOf(agent);
      const name = id ? sessionName(id) : undefined;
      const capture = deps.capture();

      switch (sub.toLowerCase()) {
        case "login":
          return login();
        case "peer":
          return peer(rest.join(" "));
        case "flush":
          if (!capture) return ok("Capture is off — nothing to flush.");
          try {
            await capture.flushAll();
            return ok(name ? `Flushed to Honcho session \`${name}\`.` : "Flushed.");
          } catch (e) {
            return fail(`Flush failed: ${describeError(e)}`);
          }
        case "config": {
          const { env: _env, apiKey, ...shown } = config;
          const lines = [
            `config file  ${config.path}`,
            "",
            JSON.stringify({ ...shown, apiKey: apiKey ? `${apiKey.slice(0, 7)}…` : "(unset)" }, null, 2),
          ];
          if (config.warnings.length) {
            lines.push("", "config file problems (run `honcho doctor` to fix):", ...config.warnings.map((w) => `  ${w}`));
          }
          return ok(lines.join("\n"));
        }
        case "":
        case "status":
          break;
        default:
          return fail(
            `Unknown subcommand \`${sub}\`. Use \`/honcho\`, \`/honcho config\`, \`/honcho flush\`, \`/honcho login\` or \`/honcho peer\`.`,
          );
      }

      const lines = [
        `peer         ${config.peerName}${config.peerNameSet ? "" : " (from $USER — set it with /honcho peer)"}`,
        `ai peer      ${config.aiPeer}`,
        `workspace    ${config.workspace}`,
        `session      ${name ?? "(none)"}`,
        `scopes       ${deps.scopesFor(cwd).join(", ") || "(none)"}`,
        `endpoint     ${config.baseUrl}`,
        `auth         ${describeAuth(config)}`,
        `capture      ${capture ? `on · ${capture.pending()} pending · last sync ${ago(capture.lastFlushedAt())}` : "off"}`,
        `peer card    last fetch ${ago(deps.lastCardAt())}`,
        `client       ${clientIdentity(deps.telemetry())}`,
      ];
      const cardError = deps.lastCardError();
      if (cardError) lines.push(`⚠ last peer card fetch failed: ${cardError}`);
      const uploadError = capture?.lastError();
      const paused = capture?.paused();
      if (paused) lines.push(`⚠ memory is paused: ${paused}`);
      // A refused upload is already told by the line above; any other failure is not.
      if (uploadError && !(paused && uploadError.includes(paused))) lines.push(`⚠ last upload failed: ${uploadError}`);
      if (!config.apiKey) lines.push("⚠ not signed in — run `/honcho login`, or set HONCHO_API_KEY or apiKey in hosts.dsh");
      if (config.warnings.length) lines.push("⚠ config file needs attention — run `honcho doctor`");
      if (name) lines.push("", sessionUrl(config.workspace, name));
      return ok(lines.join("\n"));
    },
  };
}
