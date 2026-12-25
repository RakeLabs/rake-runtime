import { afterEach, describe, expect, it } from "vitest";
import { Rake, RakeError } from "../src/index.js";
import { makeTestConnector } from "./helpers.js";

async function expectCode(promise: Promise<unknown>, code: string): Promise<RakeError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(RakeError);
    const rakeError = error as RakeError;
    expect(rakeError.code).toBe(code);
    return rakeError;
  }
  throw new Error(`Expected promise to reject with ${code}`);
}

const openRuntimes: Rake[] = [];

afterEach(async () => {
  for (const runtime of openRuntimes.splice(0)) {
    await runtime.close();
  }
});

function track(runtime: Rake): Rake {
  openRuntimes.push(runtime);
  return runtime;
}

describe("Rake.create", () => {
  it("registers connectors and named sources", async () => {
    const { factory } = makeTestConnector();
    const rake = track(
      await Rake.create({
        connectors: [factory],
        sources: { local: { connector: "test", config: {} } },
      }),
    );
    expect(rake.sources()).toEqual(["local"]);
    expect(rake.source("local").manifest.id).toBe("test");
    expect(rake.source("local").supports("storage.list")).toBe(true);
  });

  it("rejects duplicate connector ids", async () => {
    const first = makeTestConnector({ id: "dup" });
    const second = makeTestConnector({ id: "dup" });
    await expectCode(
      Rake.create({ connectors: [first.factory, second.factory] }),
      "RAKE_CONFIG_INVALID",
    );
  });

  it("rejects a source that references an unknown connector", async () => {
    const { factory } = makeTestConnector();
    await expectCode(
      Rake.create({
        connectors: [factory],
        sources: { local: { connector: "missing" } },
      }),
      "RAKE_CONNECTOR_NOT_FOUND",
    );
  });

  it("rejects invalid source configuration", async () => {
    const { factory } = makeTestConnector();
    await expectCode(
      Rake.create({
        connectors: [factory],
        sources: { local: { connector: "test", config: 42 } },
      }),
      "RAKE_CONFIG_INVALID",
    );
  });

  it("closes already-created instances when a later source fails to connect", async () => {
    const healthy = makeTestConnector({ id: "healthy" });
    const broken = makeTestConnector({ id: "broken" });

    await expectCode(
      Rake.create({
        connect: "eager",
        connectors: [healthy.factory, broken.factory],
        sources: {
          first: { connector: "healthy", config: {} },
          second: { connector: "broken", config: { failConnect: true } },
        },
      }),
      "RAKE_CONNECTION_FAILED",
    );

    expect(healthy.closedCount()).toBe(1);
    expect(broken.closedCount()).toBe(1);
    expect(broken.connectCount()).toBe(1);
  });

  it("preserves a typed connection cause code without exposing the cause message", async () => {
    const { factory } = makeTestConnector();
    const rake = track(
      await Rake.create({
        connectors: [factory],
        sources: {
          local: {
            connector: "test",
            config: { failConnect: true, typedConnectFailure: true },
          },
        },
      }),
    );

    const error = await expectCode(rake.source("local").healthCheck(), "RAKE_CONNECTION_FAILED");
    expect(error.context).toMatchObject({
      source: "local",
      connector: "test",
      causeCode: "RAKE_CONFIG_INVALID",
    });
    expect(JSON.stringify(error.context)).not.toContain("connect misconfigured");
  });

  it("does not add a cause code for untyped connection failures", async () => {
    const { factory } = makeTestConnector();
    const rake = track(
      await Rake.create({
        connectors: [factory],
        sources: { local: { connector: "test", config: { failConnect: true } } },
      }),
    );

    const error = await expectCode(rake.source("local").healthCheck(), "RAKE_CONNECTION_FAILED");
    expect(error.context).not.toHaveProperty("causeCode");
  });
});

describe("Rake.source", () => {
  it("throws for an unknown source", async () => {
    const { factory } = makeTestConnector();
    const rake = track(await Rake.create({ connectors: [factory] }));
    expect(() => rake.source("nope")).toThrowError(RakeError);
    try {
      rake.source("nope");
    } catch (error) {
      expect((error as RakeError).code).toBe("RAKE_SOURCE_NOT_FOUND");
    }
  });
});

describe("execute", () => {
  it("returns operation results", async () => {
    const { factory } = makeTestConnector();
    const rake = track(
      await Rake.create({
        connectors: [factory],
        sources: { local: { connector: "test", config: {} } },
      }),
    );
    const result = await rake.source("local").execute("echo", { value: 7 });
    expect(result).toEqual({ value: 7 });
  });

  it("connects lazily and only once", async () => {
    const { factory, connectCount } = makeTestConnector();
    const rake = track(
      await Rake.create({
        connectors: [factory],
        sources: { local: { connector: "test", config: {} } },
      }),
    );
    await rake.source("local").execute("echo", 1);
    await rake.source("local").execute("echo", 2);
    expect(connectCount()).toBe(1);
  });

  it("rejects an unknown operation", async () => {
    const { factory } = makeTestConnector();
    const rake = track(
      await Rake.create({
        connectors: [factory],
        sources: { local: { connector: "test", config: {} } },
      }),
    );
    await expectCode(rake.source("local").execute("missing", {}), "RAKE_OPERATION_UNSUPPORTED");
  });

  it("rejects an operation whose capabilities are not declared", async () => {
    const { factory } = makeTestConnector({ includeConditionalOperation: true });
    const rake = track(
      await Rake.create({
        connectors: [factory],
        sources: { local: { connector: "test", config: {} } },
      }),
    );
    await expectCode(
      rake.source("local").execute("needs-write", {}),
      "RAKE_CAPABILITY_UNSUPPORTED",
    );
  });

  it("wraps connector failures in a typed error", async () => {
    const { factory } = makeTestConnector();
    const rake = track(
      await Rake.create({
        connectors: [factory],
        sources: { local: { connector: "test", config: {} } },
      }),
    );
    const error = await expectCode(
      rake.source("local").execute("fail", {}),
      "RAKE_OPERATION_FAILED",
    );
    expect(error.cause).toBeInstanceOf(Error);
  });

  it("enforces the default timeout", async () => {
    const { factory } = makeTestConnector();
    const rake = track(
      await Rake.create({
        defaultTimeoutMs: 20,
        connectors: [factory],
        sources: { local: { connector: "test", config: { delayMs: 2000 } } },
      }),
    );
    await expectCode(rake.source("local").execute("slow", {}), "RAKE_TIMEOUT");
  });

  it("propagates caller cancellation", async () => {
    const { factory } = makeTestConnector();
    const rake = track(
      await Rake.create({
        connectors: [factory],
        sources: { local: { connector: "test", config: { delayMs: 2000 } } },
      }),
    );
    const controller = new AbortController();
    const promise = rake.source("local").execute("slow", {}, { signal: controller.signal });
    controller.abort();
    await expectCode(promise, "RAKE_ABORTED");
  });

  it("fails closed when the runtime is closed", async () => {
    const { factory } = makeTestConnector();
    const rake = await Rake.create({
      connectors: [factory],
      sources: { local: { connector: "test", config: {} } },
    });
    const handle = rake.source("local");
    await rake.close();
    await expectCode(handle.execute("echo", 1), "RAKE_RUNTIME_CLOSED");
    expect(() => rake.source("local")).toThrowError(RakeError);
  });
});

describe("stream", () => {
  it("yields every streamed item", async () => {
    const { factory } = makeTestConnector();
    const rake = track(
      await Rake.create({
        connectors: [factory],
        sources: { local: { connector: "test", config: {} } },
      }),
    );
    const items: unknown[] = [];
    for await (const item of rake.source("local").stream("stream", {})) {
      items.push(item);
    }
    expect(items).toEqual(["a", "b", "c"]);
  });

  it("rejects streaming a non-streaming operation", async () => {
    const { factory } = makeTestConnector();
    const rake = track(
      await Rake.create({
        connectors: [factory],
        sources: { local: { connector: "test", config: {} } },
      }),
    );
    await expectCode(
      (async () => {
        for await (const _item of rake.source("local").stream("echo", {})) {
          // drain
        }
      })(),
      "RAKE_OPERATION_UNSUPPORTED",
    );
  });
});

describe("close", () => {
  it("is idempotent and closes each instance once", async () => {
    const { factory, closedCount } = makeTestConnector();
    const rake = await Rake.create({
      connectors: [factory],
      sources: { local: { connector: "test", config: {} } },
    });
    await rake.close();
    await rake.close();
    expect(closedCount()).toBe(1);
    expect(rake.closed).toBe(true);
  });
});
