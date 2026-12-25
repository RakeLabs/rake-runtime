import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConnectorPlugins, Rake, RakeError, type ConnectorPlugin } from "../src/index.js";

let root: string;
const openRuntimes: Rake[] = [];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "rake-plugins-test-"));
});

afterEach(async () => {
  for (const runtime of openRuntimes.splice(0)) {
    await runtime.close();
  }
  await rm(root, { recursive: true, force: true });
});

function factorySource(
  options: { readonly id?: string; readonly exportName?: string; readonly marker?: string } = {},
): string {
  const id = options.id ?? "plugin-test";
  const exportName = options.exportName ?? "connector";
  const marker = options.marker
    ? `\nimport { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(options.marker)}, "loaded");\n`
    : "";
  return `${marker}
export const ${exportName} = {
  manifest: {
    id: ${JSON.stringify(id)},
    name: "Plugin Test",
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

async function writePlugin(
  name: string,
  options: Parameters<typeof factorySource>[0] = {},
): Promise<string> {
  const path = join(root, name);
  await writeFile(path, factorySource(options));
  return path;
}

function plugin(module: string, exportName?: string): ConnectorPlugin {
  return { module, ...(exportName === undefined ? {} : { export: exportName }) };
}

async function expectInvalid(promise: Promise<unknown>, reason: string): Promise<RakeError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(RakeError);
    const rakeError = error as RakeError;
    expect(rakeError.code).toBe("RAKE_CONFIG_INVALID");
    expect(rakeError.context).toMatchObject({ reason });
    return rakeError;
  }
  throw new Error(`Expected rejection with reason ${reason}`);
}

describe("loadConnectorPlugins", () => {
  it("loads an allowed module and returns a usable factory", async () => {
    const path = await writePlugin("first.mjs");
    const [factory] = await loadConnectorPlugins([plugin(path)], {
      allow: [path],
      baseDirectory: root,
    });
    expect(factory?.manifest.id).toBe("plugin-test");

    const rake = await Rake.create({
      connectors: factory === undefined ? [] : [factory],
      sources: { plugin: { connector: "plugin-test", config: {} } },
    });
    openRuntimes.push(rake);
    await expect(rake.source("plugin").execute("ping", undefined)).resolves.toBe("pong");
  });

  it("resolves relative modules against baseDirectory", async () => {
    const path = await writePlugin("relative.mjs");
    const [factory] = await loadConnectorPlugins([plugin("./relative.mjs")], {
      allow: ["./relative.mjs"],
      baseDirectory: root,
    });
    expect(factory?.manifest.id).toBe("plugin-test");
    expect(existsSync(path)).toBe(true);
  });

  it("accepts a named export and file URLs", async () => {
    const path = await writePlugin("named.mjs", { exportName: "plugin" });
    const url = pathToFileURL(path).href;
    const [factory] = await loadConnectorPlugins([plugin(url, "plugin")], {
      allow: [url],
      baseDirectory: root,
    });
    expect(factory?.manifest.id).toBe("plugin-test");
  });

  it("refuses to import a module that is not allow-listed", async () => {
    const marker = join(root, "imported.marker");
    const path = await writePlugin("blocked.mjs", { marker });
    const allowed = await writePlugin("allowed.mjs");

    await expectInvalid(
      loadConnectorPlugins([plugin(path)], { allow: [allowed], baseDirectory: root }),
      "not-allow-listed",
    );
    expect(existsSync(marker)).toBe(false);
  });

  it("rejects a missing or invalid export", async () => {
    const missing = join(root, "missing.mjs");
    await writeFile(missing, "export const something = 1;\n");
    await expectInvalid(
      loadConnectorPlugins([plugin(missing)], { allow: [missing], baseDirectory: root }),
      "missing-export",
    );

    const invalid = join(root, "invalid.mjs");
    await writeFile(invalid, 'export const connector = { manifest: { id: "bad id" } };\n');
    await expectInvalid(
      loadConnectorPlugins([plugin(invalid)], { allow: [invalid], baseDirectory: root }),
      "invalid-export",
    );
  });

  it("rejects an import failure without exposing the module error", async () => {
    const broken = join(root, "broken.mjs");
    await writeFile(broken, 'throw new Error("boom");\n');
    const error = await expectInvalid(
      loadConnectorPlugins([plugin(broken)], { allow: [broken], baseDirectory: root }),
      "import-failed",
    );
    expect(error.message).not.toContain("boom");
  });

  it("rejects duplicate modules and duplicate connector ids", async () => {
    const first = await writePlugin("first.mjs");
    await expectInvalid(
      loadConnectorPlugins([plugin(first), plugin(first)], {
        allow: [first],
        baseDirectory: root,
      }),
      "duplicate-module",
    );

    const second = await writePlugin("second.mjs");
    await expectInvalid(
      loadConnectorPlugins([plugin(first), plugin(second)], {
        allow: [first, second],
        baseDirectory: root,
      }),
      "duplicate-connector",
    );
  });

  it("validates descriptors, allow entries, and the base directory", async () => {
    const path = await writePlugin("first.mjs");

    await expect(
      loadConnectorPlugins([{ module: path, extra: true } as never], {
        allow: [path],
        baseDirectory: root,
      }),
    ).rejects.toMatchObject({ code: "RAKE_CONFIG_INVALID" });

    await expect(
      loadConnectorPlugins([{ module: "" } as never], {
        allow: [path],
        baseDirectory: root,
      }),
    ).rejects.toMatchObject({ code: "RAKE_CONFIG_INVALID" });

    await expectInvalid(
      loadConnectorPlugins([plugin(path)], {
        allow: ["relative-only"],
        baseDirectory: root,
      }),
      "not-allow-listed",
    );

    await expect(
      loadConnectorPlugins([plugin(path)], {
        allow: [path],
        baseDirectory: "relative",
      }),
    ).rejects.toMatchObject({ code: "RAKE_CONFIG_INVALID" });

    await expect(
      loadConnectorPlugins([plugin("node:fs")], {
        allow: ["node:fs"],
        baseDirectory: root,
      }),
    ).rejects.toMatchObject({
      code: "RAKE_CONFIG_INVALID",
      context: { reason: "unsupported-specifier" },
    });
  });

  it("does not require an allow entry when no plugin is requested", async () => {
    await expect(loadConnectorPlugins([], { allow: [], baseDirectory: root })).resolves.toEqual([]);
  });
});
