import { describe, expect, it } from "vitest";
import {
  type ConfigValidator,
  type ConnectorFactory,
  type ConnectorInstance,
  defineConnector,
  RakeError,
  runConnectorConformance,
} from "../src/index.js";

interface TestConfig {
  readonly ok: boolean;
}

const validator: ConfigValidator<TestConfig> = {
  parse(input: unknown): TestConfig {
    if (typeof input !== "object" || input === null || !("ok" in input)) {
      throw new RakeError("RAKE_CONFIG_INVALID", "config must contain a boolean 'ok'");
    }
    const { ok } = input as { ok: unknown };
    if (typeof ok !== "boolean") {
      throw new RakeError("RAKE_CONFIG_INVALID", "'ok' must be a boolean");
    }
    return { ok };
  },
  toJsonSchema: () => ({ type: "object", properties: { ok: { type: "boolean" } } }),
};

function makeConnector(
  options: { readonly brokenCapability?: boolean; readonly throwOnSecondClose?: boolean } = {},
): ConnectorFactory {
  let closed = 0;
  return defineConnector<TestConfig>({
    id: "conformance-test",
    name: "Conformance Test",
    version: "1.0.0",
    family: "storage",
    capabilities: options.brokenCapability ? ["storage.list"] : ["storage.list", "storage.read"],
    operations: [
      {
        name: "list",
        description: "list",
        requiredCapabilities: ["storage.list"],
        streaming: false,
      },
      {
        name: "read",
        description: "read",
        requiredCapabilities: options.brokenCapability ? ["storage.write"] : ["storage.read"],
        streaming: false,
      },
    ],
    configValidator: validator,
    create: (config): ConnectorInstance => ({
      connect: async () => {
        if (!config.ok) {
          throw new Error("config not ok");
        }
      },
      execute: async (operation: string) => operation,
      healthCheck: async () => ({ status: "healthy" }),
      close: async () => {
        closed += 1;
        if (options.throwOnSecondClose === true && closed > 1) {
          throw new Error("close called more than once");
        }
      },
    }),
  });
}

describe("runConnectorConformance", () => {
  it("passes for a well-behaved connector", async () => {
    const report = await runConnectorConformance(makeConnector(), {
      createConfig: () => ({ ok: true }),
      invalidConfigs: [{}, { ok: "yes" }],
    });
    expect(report.passed).toBe(true);
    expect(report.connectorId).toBe("conformance-test");
    expect(report.checks.every((check) => check.passed)).toBe(true);
  });

  it("fails when the manifest advertises an undeclared capability", async () => {
    const report = await runConnectorConformance(makeConnector({ brokenCapability: true }), {
      createConfig: () => ({ ok: true }),
    });
    expect(report.passed).toBe(false);
    const manifestCheck = report.checks.find((check) => check.name === "manifest is valid");
    expect(manifestCheck?.passed).toBe(false);
  });

  it("fails when a connector is not idempotent on close", async () => {
    const report = await runConnectorConformance(makeConnector({ throwOnSecondClose: true }), {
      createConfig: () => ({ ok: true }),
    });
    expect(report.passed).toBe(false);
    const closeCheck = report.checks.find((check) => check.name === "close is idempotent");
    expect(closeCheck?.passed).toBe(false);
  });

  it("fails when invalid configurations are accepted", async () => {
    const permissive = defineConnector<TestConfig>({
      id: "permissive",
      name: "Permissive",
      version: "1.0.0",
      family: "storage",
      capabilities: ["storage.list"],
      operations: [
        {
          name: "list",
          description: "list",
          requiredCapabilities: ["storage.list"],
          streaming: false,
        },
      ],
      configValidator: { parse: () => ({ ok: true }), toJsonSchema: () => ({ type: "object" }) },
      create: () => ({
        connect: async () => {},
        execute: async () => null,
        healthCheck: async () => ({ status: "healthy" }),
        close: async () => {},
      }),
    });
    const report = await runConnectorConformance(permissive, {
      createConfig: () => ({ ok: true }),
      invalidConfigs: [{}],
    });
    expect(report.passed).toBe(false);
  });
});
