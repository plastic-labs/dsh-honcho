/**
 * 0.1.4's plugin-config `apiKeyRef`: a custom env var name moves into
 * `hosts.dsh.apiKey` once, as a `${VAR}` reference, and is not read again.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { apiKeyRefMove, apiKeyRefNotice, loadConfig, refreshCredential, saveApiKeyRef } from "../src/config.ts";
import { createCommand } from "../src/commands.ts";

const SAVED_ENV = { ...process.env };
let dir: string;
let path: string;

beforeEach(() => {
  for (const key of Object.keys(process.env)) if (key.startsWith("HONCHO_") || key === "MY_HONCHO_KEY") delete process.env[key];
  dir = mkdtempSync(join(tmpdir(), "dsh-apikeyref-"));
  path = join(dir, "config.json");
  process.env.HONCHO_CONFIG_PATH = path;
});
afterEach(() => {
  process.env = { ...SAVED_ENV };
});

const write = (file: unknown) => writeFileSync(path, JSON.stringify(file, null, 2) + "\n");
const read = () => JSON.parse(readFileSync(path, "utf8"));
const OTHER = { claude_code: { apiKey: "claude-key", workspace: "claude_code", schemaVersion: 2 } };

describe("apiKeyRef", () => {
  test("upgrade start: the custom var replaces the file's key, as a reference, once", async () => {
    write({ peerName: "abby", apiKey: "file-key", hosts: { dsh: { workspace: "agents" }, ...OTHER } });
    process.env.MY_HONCHO_KEY = "secret-from-env";
    const config = loadConfig();
    const move = apiKeyRefMove(config, "MY_HONCHO_KEY");
    expect(move).toEqual({ ref: "MY_HONCHO_KEY", reference: "${MY_HONCHO_KEY}" });
    await saveApiKeyRef(config, move!);

    expect(config.apiKey).toBe("secret-from-env");
    const file = read();
    expect(file.hosts.dsh.apiKey).toBe("${MY_HONCHO_KEY}");
    expect(JSON.stringify(file)).not.toContain("secret-from-env");
    // Top level and other hosts untouched.
    expect(file.apiKey).toBe("file-key");
    expect(file.peerName).toBe("abby");
    expect(file.hosts.claude_code).toEqual(OTHER.claude_code);

    // Next start: the reference resolves the key; nothing moves again.
    const next = loadConfig();
    expect(next.apiKey).toBe("secret-from-env");
    expect(apiKeyRefMove(next, "MY_HONCHO_KEY")).toBeNull();
    expect(apiKeyRefNotice(next, "MY_HONCHO_KEY")).toContain("no longer read");
  });

  test("creates the file when there is none", async () => {
    process.env.MY_HONCHO_KEY = "k";
    const config = loadConfig();
    const move = apiKeyRefMove(config, "MY_HONCHO_KEY");
    expect(move).not.toBeNull();
    await saveApiKeyRef(config, move!);
    expect(existsSync(path)).toBe(true);
    expect(read()).toEqual({ hosts: { dsh: expect.objectContaining({ apiKey: "${MY_HONCHO_KEY}" }) } });
  });

  test("after the upgrade start, an existing key is kept and the notice says how to use the var", () => {
    write({ hosts: { dsh: { apiKey: "block-key", schemaVersion: 2 } } });
    process.env.MY_HONCHO_KEY = "k";
    const config = loadConfig();
    expect(apiKeyRefMove(config, "MY_HONCHO_KEY")).toBeNull();
    expect(config.apiKey).toBe("block-key");
    expect(apiKeyRefNotice(config, "MY_HONCHO_KEY")).toContain('set hosts.dsh.apiKey to "${MY_HONCHO_KEY}"');
  });

  test("skipped: HONCHO_API_KEY set, the var unset, the default name, an OAuth grant", () => {
    write({ hosts: { dsh: { workspace: "agents" } } });
    process.env.MY_HONCHO_KEY = "k";
    process.env.HONCHO_API_KEY = "env-key";
    expect(apiKeyRefMove(loadConfig(), "MY_HONCHO_KEY")).toBeNull();
    delete process.env.HONCHO_API_KEY;

    expect(apiKeyRefMove(loadConfig(), "HONCHO_API_KEY")).toBeNull();
    expect(apiKeyRefMove(loadConfig(), undefined)).toBeNull();
    delete process.env.MY_HONCHO_KEY;
    expect(apiKeyRefMove(loadConfig(), "MY_HONCHO_KEY")).toBeNull();

    process.env.MY_HONCHO_KEY = "k";
    write({ hosts: { dsh: { oauth: { accessToken: "a", refreshToken: "r", accessExpiresAt: 9e9, clientId: "dsh-honcho" } } } });
    expect(apiKeyRefMove(loadConfig(), "MY_HONCHO_KEY")).toBeNull();
  });

  test("not a valid env var name: ignored", () => {
    write({ hosts: { dsh: {} } });
    expect(apiKeyRefMove(loadConfig(), "not a var")).toBeNull();
    expect(apiKeyRefNotice(loadConfig(), "not a var")).toBeNull();
  });
});

// Review on #27: every core call on an unmigrated block must use 0.1.4's reader.
describe("unmigrated block reads like 0.1.4 everywhere", () => {
  const FILE = { apiKey: "top-level-key", hosts: { dsh: { apiKey: "block-key" } } };

  test("refreshCredential keeps the key loadConfig resolved", async () => {
    write(FILE);
    const config = loadConfig();
    expect(config.apiKey).toBe("top-level-key");
    await refreshCredential(config);
    expect(config.apiKey).toBe("top-level-key");
  });

  test("/honcho peer writes the 0.1.4 view, not v01Reader's", async () => {
    write(FILE);
    const config = loadConfig();
    const cmd = createCommand(config, {
      capture: () => undefined, sessionOf: () => ({}), scopesFor: () => [],
      lastCardAt: () => undefined, lastCardError: () => undefined,
      telemetry: () => ({}) as any, log: (() => {}) as any,
    });
    const res: any = await cmd.handler({ agent: null, rawInput: "peer alice" });
    expect(res.kind).toBe("success");
    const block = read().hosts.dsh;
    expect(block.peerName).toBe("alice");
    expect(block.apiKey).toBe("top-level-key");
  });
});

