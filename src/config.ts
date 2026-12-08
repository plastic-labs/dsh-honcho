/**
 * Config and credentials, through `@honcho-ai/harness-plugin-core`.
 *
 * The plugin owns one block, `hosts.dsh` in `~/.honcho/config.json`, and reads
 * nothing else in the file. Its settings are `apiKey` (or `oauth`, written by
 * `/honcho login`), `peerName`, `workspace`, `aiPeer` and `baseUrl`. Every other
 * behaviour is fixed. Resolution, highest wins: `HONCHO_*` env → `hosts.dsh` →
 * the defaults below.
 */

import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  configPath as coreConfigPath,
  ensureFreshCredential,
  hostMigration,
  migrateHost,
  pickCredential,
  OAuthError,
  readConfigFile,
  requestDeviceCode,
  resolveConfig,
  saveHost,
  type Credential,
  type DeviceCode,
  type Env,
  type OAuthTransport,
} from "@honcho-ai/harness-plugin-core";
import { dshHonchoReader, expandEnvRefs } from "./legacy.js";

export const HOST_DEFAULT = "dsh";

/** This plugin's OAuth client in Honcho cloud; the approval screen names it. */
export const OAUTH_CLIENT_ID = "dsh-honcho";
/** Used while `dsh-honcho` is not registered in Honcho cloud yet. */
export const FALLBACK_CLIENT_ID = "honcho-cli";

/**
 * Start a device sign-in with this plugin's client, or with `honcho-cli` when
 * cloud does not know it (`invalid_client`). The grant records the client that
 * issued it, and refresh uses that one, so a grant keeps working either way.
 */
export async function requestDevice(
  transport: OAuthTransport = {},
): Promise<{ device: DeviceCode; clientId: string }> {
  for (const clientId of [OAUTH_CLIENT_ID, FALLBACK_CLIENT_ID]) {
    try {
      return { device: await requestDeviceCode({ clientId, source: "dsh", ...transport }), clientId };
    } catch (e) {
      if (clientId === FALLBACK_CLIENT_ID || !(e instanceof OAuthError && e.code === "invalid_client")) throw e;
    }
  }
  throw new Error("unreachable");
}

/**
 * Keys this plugin read from its block before 0.2.0 and no longer does.
 * `migrateHost` drops them from `hosts.<host>` at startup.
 */
export const DEAD_HOST_KEYS = [
  "observationMode",
  "sessionStrategy",
  "sessionPeerPrefix",
  "sessionPrefix",
  "sessions",
  "injection",
  "capture",
  "messageUpload",
  "timeoutMs",
  "enabled",
];

export interface ResolvedConfig {
  host: string;
  peerName: string;
  /** False when `peerName` came from `$USER`, so `/honcho peer` can offer one. */
  peerNameSet: boolean;
  workspace: string;
  aiPeer: string;
  /** Origin only: the SDK adds `/v3` itself. */
  baseUrl: string;
  /** The token in use: `HONCHO_API_KEY`, the OAuth access token, or `apiKey`. */
  apiKey: string;
  /** Where `apiKey` came from, and the state of an OAuth grant. */
  auth?: Omit<Credential, "token">;
  /** Problems in the file; `honcho doctor` fixes them. */
  warnings: string[];
  /** Old settings still honoured this release, each with what replaces it. */
  deprecations: string[];
  /** The config file. */
  path: string;
  /** Environment the file path and `HONCHO_*` overrides were read from. */
  env: Env;
}

/**
 * `process.env`, with `HONCHO_CONFIG_PATH` set when the plugin row overrides the
 * file, or when only 0.1.x's `HONCHO_CONFIG_DIR` is set (read for one more release).
 */
export function envFor(override?: string, base: Env = process.env): Env {
  if (override) return { ...base, HONCHO_CONFIG_PATH: override.replace(/^~(?=$|\/)/, homedir()) };
  const legacyDir = base.HONCHO_CONFIG_DIR;
  if (legacyDir && !base.HONCHO_CONFIG_PATH) {
    return { ...base, HONCHO_CONFIG_PATH: join(legacyDir.replace(/^~(?=$|\/)/, homedir()), "config.json") };
  }
  return base;
}

/** Old environment variables this release still reads, with what to use instead. */
function deprecatedEnv(env: Env, override?: string): string[] {
  const out: string[] = [];
  if (!override && env.HONCHO_CONFIG_DIR && !env.HONCHO_CONFIG_PATH) {
    out.push("HONCHO_CONFIG_DIR is deprecated and will stop working in the next release; set HONCHO_CONFIG_PATH to the file instead.");
  }
  return out;
}

export function configPath(env: Env = process.env): string {
  return coreConfigPath(env);
}

/** Where this plugin keeps its own files (cursors, log): next to the config file. */
export function dataDir(env: Env = process.env): string {
  return join(dirname(configPath(env)), "dsh");
}

/** The SDK builds `/v3/...` paths itself, so a stored `/v3` suffix would double it. */
function stripVersion(url: string): string {
  return url.replace(/(?:\/v3)+\/?$/i, "");
}

/**
 * Resolve this host's settings. Reads the file as `migrateConfig` will leave it,
 * so the first run after an upgrade already sees settings that are still at the
 * top level, before the migration has been written.
 */
export function loadConfig(
  options: { configPath?: string; host?: string; env?: Env } = {},
): ResolvedConfig {
  const base = options.env ?? process.env;
  const env = envFor(options.configPath, base);
  const host = options.host || HOST_DEFAULT;
  const file = migratedView(readConfigFile(env), host);
  // aiPeer defaults to the host key (core's default); workspace stays `dsh` for
  // a renamed host, as it was before 0.2.0.
  const cfg = resolveConfig(file, { host, env, defaults: { workspace: HOST_DEFAULT } });
  const block = (file.hosts as Record<string, Record<string, unknown>> | undefined)?.[host];
  const baseUrl = stripVersion(cfg.baseUrl);
  const picked = pickCredential(file, { host, baseUrl, env, legacy: dshHonchoReader });
  // A key carried over from 0.1.x may be a `${VAR}` reference, resolved per read.
  const credential = picked?.source === "apiKey" ? { ...picked, token: expandEnvRefs(picked.token, env) } : picked;
  return {
    host,
    peerName: cfg.peerName,
    peerNameSet: Boolean(env.HONCHO_PEER_NAME || (typeof block?.peerName === "string" && block.peerName)),
    workspace: cfg.workspace,
    aiPeer: cfg.aiPeer,
    baseUrl,
    apiKey: credential?.token ?? "",
    ...(credential ? { auth: withoutToken(credential) } : {}),
    warnings: cfg.warnings,
    deprecations: deprecatedEnv(base, options.configPath),
    path: configPath(env),
    env,
  };
}

function withoutToken({ token: _token, ...auth }: Credential): Omit<Credential, "token"> {
  return auth;
}

/** The file with this host's block as `migrateConfig` will leave it, in memory. */
function migratedView(file: Record<string, any>, host: string): Record<string, any> {
  const { set, remove } = hostMigration(file, host, DEAD_HOST_KEYS, dshHonchoReader);
  if (!Object.keys(set).length && !remove.length) return file;
  const block: Record<string, unknown> = { ...(file.hosts?.[host] ?? {}), ...set };
  for (const key of remove) delete block[key];
  return { ...file, hosts: { ...(file.hosts ?? {}), [host]: block } };
}

/**
 * Move an older file's settings into this host's block: top-level `apiKey`,
 * `peerName` and `baseUrl`, old key names, and `DEAD_HOST_KEYS`. Never touches
 * the top level or another host's block. Returns what changed.
 */
export function migrateConfig(config: Pick<ResolvedConfig, "path" | "host">): Promise<string[]> {
  return migrateHost(config.path, config.host, DEAD_HOST_KEYS, dshHonchoReader);
}

/**
 * 0.1.4's plugin-config `apiKeyRef` named the env var holding the API key
 * (default `HONCHO_API_KEY`), and that var beat the key in the file. 0.2.0
 * moves a custom name into `hosts.<host>.apiKey` once, as a `${VAR}` reference
 * so the secret is never written, and doesn't read `apiKeyRef` again.
 */
export interface ApiKeyRefMove {
  /** The env var `apiKeyRef` named. */
  ref: string;
  /** What `hosts.<host>.apiKey` gets: `${ref}`. */
  reference: string;
}

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

function blockOf(config: Pick<ResolvedConfig, "env" | "host">): Record<string, unknown> {
  const file = readConfigFile(config.env);
  const hosts = file.hosts;
  const block = hosts && typeof hosts === "object" ? (hosts as Record<string, unknown>)[config.host] : undefined;
  return block && typeof block === "object" && !Array.isArray(block) ? (block as Record<string, unknown>) : {};
}

/** A custom `apiKeyRef` to name an env var other than `HONCHO_API_KEY`, else undefined. */
function customRef(apiKeyRef: string | undefined): string | undefined {
  const name = apiKeyRef?.trim();
  return name && name !== "HONCHO_API_KEY" && ENV_NAME.test(name) ? name : undefined;
}

/**
 * The move to make this start, or null. Needs `apiKeyRef`'s var to be set and
 * `HONCHO_API_KEY` unset (which beat it in 0.1.4). On the upgrade start (the
 * block has no `schemaVersion` yet) it replaces the block's key, as 0.1.4 let
 * the var win over the file; later it only fills a block with no credential.
 */
export function apiKeyRefMove(config: ResolvedConfig, apiKeyRef: string | undefined): ApiKeyRefMove | null {
  const ref = customRef(apiKeyRef);
  if (!ref || config.env.HONCHO_API_KEY?.trim() || !config.env[ref]?.trim()) return null;
  const block = blockOf(config);
  const reference = `\${${ref}}`;
  if (block.apiKey === reference || (block.oauth && typeof block.oauth === "object")) return null;
  const upgrading = block.schemaVersion === undefined;
  if (!upgrading && typeof block.apiKey === "string" && block.apiKey.trim()) return null;
  return { ref, reference };
}

/** Write the move into this host's block (locked, atomic) and use the key for this run. */
export async function saveApiKeyRef(config: ResolvedConfig, move: ApiKeyRefMove): Promise<void> {
  config.apiKey = expandEnvRefs(move.reference, config.env);
  config.auth = { source: "apiKey" } as Omit<Credential, "token">;
  await saveHost(config.path, config.host, { apiKey: move.reference }, dshHonchoReader);
}

/** One line for a later start where `apiKeyRef` still names a var the block doesn't use, else null. */
export function apiKeyRefNotice(config: ResolvedConfig, apiKeyRef: string | undefined): string | null {
  const ref = customRef(apiKeyRef);
  if (!ref) return null;
  if (blockOf(config).apiKey === `\${${ref}}`) {
    return `apiKeyRef is no longer read; hosts.${config.host}.apiKey holds \${${ref}}. You can remove apiKeyRef from the plugin config.`;
  }
  return `apiKeyRef ("${ref}") is no longer read. To use that key, set hosts.${config.host}.apiKey to "\${${ref}}" or set HONCHO_API_KEY.`;
}

/**
 * Refresh an OAuth access token near expiry and put the result on `config`.
 * A no-op for API keys. Every refresh supersedes the previous access token, so
 * this runs before each batch of requests rather than once.
 */
export async function refreshCredential(config: ResolvedConfig): Promise<Credential | null> {
  const cred = await ensureFreshCredential({
    path: config.path,
    host: config.host,
    baseUrl: config.baseUrl,
    env: config.env,
    // An unmigrated block must be read the way 0.1.4 read it, as `loadConfig` does.
    legacy: dshHonchoReader,
  });
  if (!cred) return null;
  const token = cred.source === "apiKey" ? expandEnvRefs(cred.token, config.env) : cred.token;
  config.apiKey = token;
  config.auth = withoutToken(cred);
  return { ...cred, token };
}

/** One line naming the credential in use, for `/honcho`. */
export function describeAuth(config: ResolvedConfig): string {
  const a = config.auth;
  if (!a) return "none";
  if (a.source === "env") return "HONCHO_API_KEY";
  if (a.source === "apiKey") return "apiKey";
  if (a.reauthRequired) return "signed in, expired — run `/honcho login`";
  const mins = a.expiresAt ? Math.round((a.expiresAt - Date.now() / 1000) / 60) : 0;
  return mins > 0 ? `signed in (token refreshes in ${mins}m)` : "signed in (token expired)";
}

/** Deep link into the Honcho GUI. The web app lives at the production host
 *  regardless of API endpoint, matching the other integrations. */
export function sessionUrl(workspace: string, session: string): string {
  return `https://app.honcho.dev/explore?workspace=${encodeURIComponent(workspace)}&view=sessions&session=${encodeURIComponent(session)}`;
}

/** Honcho session id for a dsh session: the dsh id itself, sanitized. */
export function sessionName(dshSessionId: string): string {
  return dshSessionId.toLowerCase().replace(/[^a-z0-9-_]/g, "-");
}
