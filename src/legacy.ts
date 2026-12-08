/**
 * How dsh-honcho 0.1.x (last: 0.1.4) read its settings, so the upgrade keeps the
 * key, server, workspace and peer that release used.
 *
 * 0.1.4 resolved config in its own `core-shim.ts`, not through
 * `@honcho-ai/harness-plugin-core`, and it read the file differently from core's
 * `v01Reader`:
 *
 * - API key: `hosts.<host>.auth.apiKey`, then top-level `auth.apiKey`, then
 *   top-level `apiKey`. `${VAR}` references were expanded at read time. 0.1.4
 *   ignored `hosts.<host>.apiKey`; it is taken last here, so a key someone put
 *   in the block is kept rather than deleted by the migration.
 * - Server: top level only — `baseUrl`, then `endpoint.baseUrl`, then
 *   `endpoint.environment` (`production` / `local`), else Honcho cloud. A block
 *   `baseUrl` was never read, so the migration drops it.
 * - `peerName` and `workspace`: the block, then the top level.
 * - `aiPeer`: the block only (the host key otherwise, which is also core's default).
 *
 * 0.1.4 never wrote the file, so what it read is everything there is to carry over.
 */

import type { LegacyReader, LegacySettings } from "@honcho-ai/harness-plugin-core";

const LEGACY_ENVIRONMENT_URLS: Record<string, string> = {
  production: "https://api.honcho.dev",
  local: "http://localhost:8000",
};

const isObj = (v: unknown): v is Record<string, any> => v !== null && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);

export const dshHonchoReader: LegacyReader = (file, host) => {
  const block = isObj(file.hosts) && isObj(file.hosts[host]) ? file.hosts[host] : {};
  const endpoint = isObj(file.endpoint) ? file.endpoint : {};
  const out: LegacySettings = {};

  // Copied as written, `${VAR}` included: expanding it here would write the
  // secret into the file. `expandEnvRefs` resolves it at read time, as 0.1.4 did.
  const apiKey =
    str(isObj(block.auth) ? block.auth.apiKey : undefined) ??
    str(isObj(file.auth) ? file.auth.apiKey : undefined) ??
    str(file.apiKey) ??
    str(block.apiKey);
  if (apiKey) out.apiKey = apiKey;

  const baseUrl =
    str(file.baseUrl) ??
    str(endpoint.baseUrl) ??
    (typeof endpoint.environment === "string" ? LEGACY_ENVIRONMENT_URLS[endpoint.environment] : undefined);
  if (baseUrl) out.baseUrl = baseUrl;

  const peerName = str(block.peerName) ?? str(file.peerName);
  if (peerName) out.peerName = peerName;

  const workspace = str(block.workspace) ?? str(file.workspace);
  if (workspace) out.workspace = workspace;

  const aiPeer = str(block.aiPeer);
  if (aiPeer) out.aiPeer = aiPeer;

  return out;
};

/** `${ENV_VAR}` references, expanded the way 0.1.4 did: an unset variable is "". */
export function expandEnvRefs(value: string, env: Record<string, string | undefined> = process.env): string {
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, name: string) => env[name] ?? "").trim();
}
