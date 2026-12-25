import { writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli.js";
import { createRecordingIo, makeTempDir } from "./helpers.js";

function pluginSource(id: string): string {
  return `
export const connector = {
  manifest: {
    id: ${JSON.stringify(id)},
    name: "CLI Plugin",
    version: "1.0.0",
    apiVersion: "1.0.0",
    family: "custom",
    capabilities: ["custom.ping"],
    configSchema: { type: "object" },
    operations: [
      {
        name: "ping",
        description: "Returns pong",
        streaming: false,
        requiredCapabilities: ["custom.ping"]
      }
    ]
  },
  validateConfig(input) {
    if (typeof input !== "object" || input === null) {
      throw new Error("plugin config must be an object");
    }
    return input;
  },
  async create() {
    return {
      connect: async () => {},
      execute: async () => "pong",
      healthCheck: async () => ({ status: "healthy" }),
      close: async () => {}
    };
  }
};
`;
}

let temp: { dir: string; cleanup: () => Promise<void> };

beforeEach(async () => {
  temp = await makeTempDir();
  await writeFile(path.join(temp.dir, "plugin.mjs"), pluginSource("plugin-test"), "utf8");
  await writeFile(
    path.join(temp.dir, "config.json"),
    JSON.stringify({
      connectors: ["plugin-test"],
      sources: { p: { connector: "plugin-test", config: {} } },
    }),
    "utf8",
  );
});

afterEach(async () => {
  await temp.cleanup();
});

async function run(
  argv: readonly string[],
): Promise<{ code: number; stdout: string; stderr: string }> {
  const io = createRecordingIo({ cwd: temp.dir });
  const code = await runCli(argv, { io, handleSigint: false });
  return { code, stdout: io.stdoutLines.join("\n"), stderr: io.stderrLines.join("\n") };
}

describe("CLI connector plugins", () => {
  it("validates, lists, and runs a connector loaded with --plugin", async () => {
    const validated = await run([
      "config",
      "validate",
      "--config",
      "config.json",
      "--plugin",
      "./plugin.mjs",
    ]);
    expect(validated.code).toBe(0);
    expect(validated.stdout).toContain("connectors: plugin-test");

    const listed = await run([
      "sources",
      "list",
      "--config",
      "config.json",
      "--plugin",
      "./plugin.mjs",
    ]);
    expect(listed.code).toBe(0);
    expect(listed.stdout).toContain("p  [plugin-test]");
    expect(listed.stdout).toContain("custom.ping");

    const ran = await run([
      "run",
      "--config",
      "config.json",
      "--source",
      "p",
      "--operation",
      "ping",
      "--plugin",
      "./plugin.mjs",
    ]);
    expect(ran.code).toBe(0);
    expect(ran.stdout).toBe('"pong"');
  });

  it("does not load a plugin named only by the config file", async () => {
    const result = await run(["config", "validate", "--config", "config.json"]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("RAKE_CONNECTOR_NOT_FOUND");
  });

  it("lists plugin connectors alongside built-ins", async () => {
    const result = await run(["connectors", "list", "--plugin", "./plugin.mjs", "--json"]);
    expect(result.code).toBe(0);
    const parsed = JSON.parse(result.stdout) as {
      connectors: readonly { id: string }[];
    };
    expect(parsed.connectors.map((entry) => entry.id)).toContain("plugin-test");
    expect(parsed.connectors.map((entry) => entry.id)).toContain("filesystem");
  });

  it("reports import failures and built-in id conflicts", async () => {
    const missing = await run(["connectors", "list", "--plugin", "./missing.mjs"]);
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain("RAKE_CONFIG_INVALID");
    expect(missing.stderr).toContain("import-failed");

    await writeFile(path.join(temp.dir, "conflict.mjs"), pluginSource("filesystem"), "utf8");
    const conflict = await run(["connectors", "list", "--plugin", "./conflict.mjs"]);
    expect(conflict.code).toBe(1);
    expect(conflict.stderr).toContain("RAKE_CONFIG_INVALID");
    expect(conflict.stderr).toContain("conflicts");
  });
});
