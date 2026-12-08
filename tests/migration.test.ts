/**
 * The upgrade from dsh-honcho 0.1.4 (M1, M2).
 *
 * Each fixture is a config file a 0.1.4 user could have. For every one, the key,
 * server, workspace, peer and AI peer after the migration must equal what 0.1.4
 * itself resolved (its resolver is vendored in `fixtures/core-shim-0.1.4.ts`),
 * nothing outside `hosts.dsh` may change, a second run must change nothing, and
 * a file written by a newer plugin must be left alone.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { v01Reader } from "@honcho-ai/harness-plugin-core";

import { loadConfig, migrateConfig } from "../src/config.ts";
import { dshHonchoReader } from "../src/legacy.ts";
import { loadConfig as loadConfig014 } from "./fixtures/core-shim-0.1.4.ts";

const SAVED_ENV = { ...process.env };
beforeEach(() => {
  for (const key of Object.keys(process.env)) if (key.startsWith("HONCHO_")) delete process.env[key];
  process.env.USER = "os-user";
});
afterEach(() => {
  process.env = { ...SAVED_ENV };
});

/** Another plugin's block, already on schema 2. Must come through byte-identical. */
const CLAUDE_BLOCK = {
  apiKey: "claude-key",
  peerName: "abby",
  workspace: "claude_code",
  schemaVersion: 2,
};

const FIXTURES: Record<string, Record<string, unknown>> = {
  // The README's example for 0.1.4: a `${VAR}` key and the server at the top level.
  "readme example": {
    baseUrl: "https://api.honcho.dev/v3",
    auth: { apiKey: "${HONCHO_TEST_KEY}" },
    peerName: "abby",
    hosts: {
      dsh: { workspace: "agents", aiPeer: "deepseek", injection: { perTurn: ["dialectic"] }, sessionStrategy: "per-repo" },
      claude_code: CLAUDE_BLOCK,
    },
  },
  // A file another plugin wrote first: flat key, legacy endpoint spelling.
  "legacy endpoint, flat key": {
    apiKey: "flat-key",
    endpoint: { environment: "local" },
    workspace: "shared",
    sessions: { "/home/abby": "home" },
    hosts: { dsh: { peerName: "abby-dsh" }, claude_code: CLAUDE_BLOCK },
  },
  // A key in the block's `auth`, beating the top-level one; 0.1.4 ignored a block `baseUrl`.
  "block auth key, block baseUrl": {
    apiKey: "top-key",
    auth: { apiKey: "top-auth-key" },
    hosts: { dsh: { auth: { apiKey: "block-auth-key" }, baseUrl: "http://localhost:9999" } },
  },
  // Nothing set at all for dsh: defaults everywhere.
  "only another plugin": {
    hosts: { claude_code: CLAUDE_BLOCK },
  },
};

function writeFixture(file: Record<string, unknown>): string {
  const path = join(mkdtempSync(join(tmpdir(), "dsh-honcho-m1-")), "config.json");
  writeFileSync(path, JSON.stringify(file, null, 2));
  return path;
}

/** What 0.1.4 resolved, in the fields the migration has to keep. */
function resolved014(path: string) {
  const c = loadConfig014({ configPath: path });
  return { apiKey: c.apiKey, baseUrl: c.baseUrl, workspace: c.workspace, peerName: c.peerName, aiPeer: c.aiPeer };
}

function resolvedNow(path: string) {
  const c = loadConfig({ configPath: path });
  return { apiKey: c.apiKey, baseUrl: c.baseUrl, workspace: c.workspace, peerName: c.peerName, aiPeer: c.aiPeer };
}

const withoutDsh = (file: Record<string, any>) => {
  const { dsh: _dsh, ...hosts } = file.hosts ?? {};
  return { ...file, hosts };
};

describe("M1: upgrade from 0.1.4", () => {
  for (const [name, fixture] of Object.entries(FIXTURES)) {
    test(name, async () => {
      process.env.HONCHO_TEST_KEY = "expanded-secret";
      const path = writeFixture(fixture);
      const before = resolved014(path);

      // Read before the migration is written, as the first run after an upgrade does.
      expect(resolvedNow(path)).toEqual(before);

      await migrateConfig({ path, host: "dsh" });
      const after = JSON.parse(readFileSync(path, "utf-8"));

      // Same key, server, workspace, peer and AI peer as 0.1.4.
      expect(resolvedNow(path)).toEqual(before);
      // The top level and every other host are untouched.
      expect(withoutDsh(after)).toEqual(withoutDsh(fixture));
      // A file with nothing for dsh gets no block; otherwise the block is marked
      // and no dead 0.1.x key survives in it.
      if (after.hosts.dsh) {
        expect(after.hosts.dsh.schemaVersion).toBe(2);
        for (const dead of ["injection", "sessionStrategy", "auth", "observationMode"]) expect(after.hosts.dsh[dead]).toBeUndefined();
      }
      // A `${VAR}` key stays a reference in the file.
      expect(JSON.stringify(after)).not.toContain("expanded-secret");

      // A second run is a no-op.
      const bytes = readFileSync(path, "utf-8");
      expect(await migrateConfig({ path, host: "dsh" })).toEqual([]);
      expect(readFileSync(path, "utf-8")).toBe(bytes);
    });
  }

  test("a file from a newer plugin is not migrated", async () => {
    const path = writeFixture({ schemaVersion: 99, apiKey: "k", hosts: { dsh: { workspace: "w" } } });
    const bytes = readFileSync(path, "utf-8");
    await migrateConfig({ path, host: "dsh" }).catch(() => []);
    expect(readFileSync(path, "utf-8")).toBe(bytes);
  });

  test("core's v01Reader would not keep what 0.1.4 used (why dsh has its own reader)", () => {
    const differs = Object.entries(FIXTURES).filter(([, f]) => {
      const sorted = (o: Record<string, unknown>) => JSON.stringify(Object.entries(o).filter(([, v]) => v !== undefined).sort());
      return sorted(dshHonchoReader(f as never, "dsh")) !== sorted(v01Reader(f as never, "dsh"));
    });
    expect(differs.map(([name]) => name)).toEqual(["legacy endpoint, flat key", "block auth key, block baseUrl"]);
  });
});

describe("M2: a shared file", () => {
  test("a migrated claude_code block and old top-level keys stay exactly as they are", async () => {
    const shared = {
      apiKey: "old-top-key",
      peerName: "abby",
      workspace: "old-shared",
      saveMessages: true,
      sessionStrategy: "per-directory",
      globalOverride: false,
      hosts: {
        claude_code: CLAUDE_BLOCK,
        opencode: { workspace: "opencode", observationMode: "unified" },
      },
    };
    const path = writeFixture(shared);
    await migrateConfig({ path, host: "dsh" });
    const after = JSON.parse(readFileSync(path, "utf-8"));
    expect(withoutDsh(after)).toEqual(shared);
    expect(after.hosts.dsh).toEqual({
      apiKey: "old-top-key",
      peerName: "abby",
      workspace: "old-shared",
      schemaVersion: 2,
    });
  });
});

describe("HONCHO_CONFIG_DIR", () => {
  test("is still read for one release, with a deprecation note", () => {
    const path = writeFixture({ hosts: { dsh: { apiKey: "dir-key", schemaVersion: 2 } } });
    const dir = path.slice(0, -"/config.json".length);
    process.env.HONCHO_CONFIG_DIR = dir;
    const c = loadConfig();
    expect(c.path).toBe(path);
    expect(c.apiKey).toBe("dir-key");
    expect(c.deprecations).toHaveLength(1);
    expect(c.deprecations[0]).toContain("HONCHO_CONFIG_PATH");
  });

  test("HONCHO_CONFIG_PATH wins, with no note", () => {
    const path = writeFixture({ hosts: { dsh: { apiKey: "path-key", schemaVersion: 2 } } });
    process.env.HONCHO_CONFIG_DIR = "/nonexistent";
    process.env.HONCHO_CONFIG_PATH = path;
    const c = loadConfig();
    expect(c.apiKey).toBe("path-key");
    expect(c.deprecations).toEqual([]);
  });
});
