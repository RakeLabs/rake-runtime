import { describe, expect, it } from "vitest";
import { defineConnector, isConnectorFactory, type ConnectorInstance } from "../src/index.js";

const create = (): ConnectorInstance => ({
  connect: async () => {},
  execute: async () => undefined,
  healthCheck: async () => ({ status: "healthy" }),
  close: async () => {},
});

describe("isConnectorFactory", () => {
  it("accepts factories created by defineConnector", () => {
    const factory = defineConnector({
      id: "sample",
      name: "Sample",
      version: "1.0.0",
      family: "custom",
      capabilities: ["custom.ping"],
      operations: [
        {
          name: "ping",
          description: "Ping",
          requiredCapabilities: ["custom.ping"],
          streaming: false,
        },
      ],
      configValidator: {
        parse: (input) => input,
        toJsonSchema: () => ({ type: "object" }),
      },
      create,
    });
    expect(isConnectorFactory(factory)).toBe(true);
  });

  it("rejects values that are not complete factories", () => {
    const factory = defineConnector({
      id: "sample",
      name: "Sample",
      version: "1.0.0",
      family: "custom",
      capabilities: ["custom.ping"],
      operations: [
        {
          name: "ping",
          description: "Ping",
          requiredCapabilities: ["custom.ping"],
          streaming: false,
        },
      ],
      configValidator: {
        parse: (input) => input,
        toJsonSchema: () => ({ type: "object" }),
      },
      create,
    });

    expect(isConnectorFactory(undefined)).toBe(false);
    expect(isConnectorFactory(null)).toBe(false);
    expect(isConnectorFactory(42)).toBe(false);
    expect(isConnectorFactory({})).toBe(false);
    expect(isConnectorFactory({ ...factory, create: "nope" })).toBe(false);
    expect(
      isConnectorFactory({
        ...factory,
        manifest: { ...factory.manifest, capabilities: [] },
      }),
    ).toBe(false);
  });

  it("does not throw for a malformed manifest", () => {
    expect(() =>
      isConnectorFactory({
        manifest: { id: "Bad Id" },
        validateConfig: () => ({}),
        create: async () => create(),
      }),
    ).not.toThrow();
    expect(
      isConnectorFactory({
        manifest: { id: "Bad Id" },
        validateConfig: () => ({}),
        create: async () => create(),
      }),
    ).toBe(false);
  });

  it("does not execute a factory", () => {
    let created = 0;
    const factory = defineConnector({
      id: "sample",
      name: "Sample",
      version: "1.0.0",
      family: "custom",
      capabilities: ["custom.ping"],
      operations: [
        {
          name: "ping",
          description: "Ping",
          requiredCapabilities: ["custom.ping"],
          streaming: false,
        },
      ],
      configValidator: {
        parse: (input) => input,
        toJsonSchema: () => ({ type: "object" }),
      },
      create: () => {
        created += 1;
        return create();
      },
    });
    expect(isConnectorFactory(factory)).toBe(true);
    expect(created).toBe(0);
    expect(() => factory.validateConfig({})).not.toThrow();
  });
});
