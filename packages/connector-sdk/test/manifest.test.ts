import { describe, expect, it } from "vitest";
import {
  assertValidManifest,
  CONNECTOR_API_VERSION,
  type ConnectorManifest,
  RakeError,
} from "../src/index.js";

function validManifest(overrides: Partial<ConnectorManifest> = {}): ConnectorManifest {
  return {
    id: "demo",
    name: "Demo Connector",
    version: "1.0.0",
    apiVersion: CONNECTOR_API_VERSION,
    family: "storage",
    capabilities: ["storage.list"],
    configSchema: { type: "object" },
    operations: [
      {
        name: "list",
        description: "List entries",
        requiredCapabilities: ["storage.list"],
        streaming: false,
      },
    ],
    ...overrides,
  };
}

function capture(fn: () => void): RakeError {
  try {
    fn();
  } catch (error) {
    if (error instanceof RakeError) {
      return error;
    }
    throw error;
  }
  throw new Error("Expected the call to throw");
}

describe("assertValidManifest", () => {
  it("accepts a valid manifest", () => {
    expect(() => {
      assertValidManifest(validManifest());
    }).not.toThrow();
  });

  it("rejects an invalid connector id", () => {
    const error = capture(() => {
      assertValidManifest(validManifest({ id: "Not Valid" }));
    });
    expect(error.code).toBe("RAKE_MANIFEST_INVALID");
  });

  it("rejects a non-semver version", () => {
    const error = capture(() => {
      assertValidManifest(validManifest({ version: "1.0" }));
    });
    expect(error.code).toBe("RAKE_MANIFEST_INVALID");
  });

  it("rejects an incompatible API major version", () => {
    const error = capture(() => {
      assertValidManifest(validManifest({ apiVersion: "2.0.0" }));
    });
    expect(error.code).toBe("RAKE_API_VERSION_MISMATCH");
  });

  it("rejects an empty capability list", () => {
    const error = capture(() => {
      assertValidManifest(validManifest({ capabilities: [] }));
    });
    expect(error.code).toBe("RAKE_MANIFEST_INVALID");
  });

  it("rejects duplicate capabilities", () => {
    const error = capture(() => {
      assertValidManifest(validManifest({ capabilities: ["storage.list", "storage.list"] }));
    });
    expect(error.code).toBe("RAKE_MANIFEST_INVALID");
  });

  it("rejects duplicate operation names", () => {
    const error = capture(() => {
      assertValidManifest(
        validManifest({
          operations: [
            {
              name: "list",
              description: "one",
              requiredCapabilities: ["storage.list"],
              streaming: false,
            },
            {
              name: "list",
              description: "two",
              requiredCapabilities: ["storage.list"],
              streaming: false,
            },
          ],
        }),
      );
    });
    expect(error.code).toBe("RAKE_MANIFEST_INVALID");
  });

  it("rejects an unknown family", () => {
    const error = capture(() => {
      assertValidManifest(validManifest({ family: "unknown" as ConnectorManifest["family"] }));
    });
    expect(error.code).toBe("RAKE_MANIFEST_INVALID");
  });
});
