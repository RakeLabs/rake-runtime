import { writeFile } from "node:fs/promises";
import path from "node:path";
import { isRakeError, type RakeError } from "@rake/connector-sdk";
import { describe, expect, it } from "vitest";
import {
  createEnvSecretAccessor,
  MAX_CONFIG_BYTES,
  parseCliConfig,
  prepareConfig,
  readConfigFile,
} from "../src/config.js";
import { BUILT_IN_CONNECTORS } from "../src/registry.js";
import { makeTempDir } from "./helpers.js";

function expectCode(fn: () => unknown, code: string): RakeError {
  try {
    fn();
  } catch (error) {
    expect(isRakeError(error)).toBe(true);
    const rakeError = error as RakeError;
    expect(rakeError.code).toBe(code);
    return rakeError;
  }
  throw new Error("Expected the function to throw");
}

describe("parseCliConfig", () => {
  it("accepts a minimal document", () => {
    expect(parseCliConfig({})).toEqual({});
  });

  it("rejects unknown top-level properties", () => {
    expectCode(() => parseCliConfig({ extra: true }), "RAKE_CONFIG_INVALID");
  });

  it("rejects an invalid default timeout", () => {
    expectCode(() => parseCliConfig({ defaultTimeoutMs: 0 }), "RAKE_CONFIG_INVALID");
  });
});

describe("prepareConfig", () => {
  it("defaults to every allow-listed connector, sorted", () => {
    const prepared = prepareConfig({});
    expect(prepared.connectorIds).toEqual(Object.keys(BUILT_IN_CONNECTORS).sort());
    expect(prepared.factories).toHaveLength(prepared.connectorIds.length);
  });

  it("validates each source configuration without connecting", () => {
    const prepared = prepareConfig({
      connectors: ["filesystem"],
      sources: { data: { connector: "filesystem", config: { root: "." } } },
    });
    expect(prepared.sources.data).toEqual({ connector: "filesystem", config: { root: "." } });
  });

  it("rejects duplicate connector ids", () => {
    expectCode(
      () => prepareConfig({ connectors: ["filesystem", "filesystem"] }),
      "RAKE_CONFIG_INVALID",
    );
  });

  it("rejects connectors outside the allow-list", () => {
    expectCode(() => prepareConfig({ connectors: ["nope"] }), "RAKE_CONNECTOR_NOT_FOUND");
  });

  it("rejects a source whose connector is not allow-listed", () => {
    const error = expectCode(
      () =>
        prepareConfig({
          connectors: ["filesystem"],
          sources: { db: { connector: "postgres", config: {} } },
        }),
      "RAKE_CONFIG_INVALID",
    );
    expect(error.context.source).toBe("db");
  });

  it("surfaces an invalid source configuration with its source name", () => {
    const error = expectCode(
      () =>
        prepareConfig({
          connectors: ["filesystem"],
          sources: { data: { connector: "filesystem", config: {} } },
        }),
      "RAKE_CONFIG_INVALID",
    );
    expect(error.context.source).toBe("data");
  });
});

describe("createEnvSecretAccessor", () => {
  it("resolves a configured reference from the environment", () => {
    const accessor = createEnvSecretAccessor(
      { db: { env: "RAKE_TEST_DB_PASSWORD" } },
      { RAKE_TEST_DB_PASSWORD: "s3cret" },
    );
    expect(accessor.get("db")).toBe("s3cret");
  });

  it("fails closed for an unknown reference", () => {
    const accessor = createEnvSecretAccessor({}, {});
    expectCode(() => accessor.get("missing"), "RAKE_CONFIG_INVALID");
  });

  it("fails closed when the environment variable is unset and never leaks a value", () => {
    const accessor = createEnvSecretAccessor({ db: { env: "RAKE_TEST_MISSING" } }, {});
    const error = expectCode(() => accessor.get("db"), "RAKE_CONFIG_INVALID");
    expect(JSON.stringify(error)).not.toContain("s3cret");
  });
});

describe("readConfigFile", () => {
  it("reads and parses JSON", async () => {
    const temp = await makeTempDir();
    try {
      const file = path.join(temp.dir, "rake.json");
      await writeFile(file, JSON.stringify({ connectors: ["filesystem"] }), "utf8");
      await expect(readConfigFile(file)).resolves.toEqual({ connectors: ["filesystem"] });
    } finally {
      await temp.cleanup();
    }
  });

  it("rejects invalid JSON and missing files", async () => {
    const temp = await makeTempDir();
    try {
      const invalid = path.join(temp.dir, "invalid.json");
      await writeFile(invalid, "{", "utf8");
      await expect(readConfigFile(invalid)).rejects.toMatchObject({
        code: "RAKE_CONFIG_INVALID",
      });
      await expect(readConfigFile(path.join(temp.dir, "missing.json"))).rejects.toMatchObject({
        code: "RAKE_CONFIG_INVALID",
      });
    } finally {
      await temp.cleanup();
    }
  });

  it("rejects a file above the byte bound", async () => {
    const temp = await makeTempDir();
    try {
      const large = path.join(temp.dir, "large.json");
      await writeFile(large, "x".repeat(MAX_CONFIG_BYTES + 1), "utf8");
      await expect(readConfigFile(large)).rejects.toMatchObject({ code: "RAKE_CONFIG_INVALID" });
    } finally {
      await temp.cleanup();
    }
  });
});
