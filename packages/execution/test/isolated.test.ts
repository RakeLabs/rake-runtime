import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  createIsolatedExecutionProvider,
  type ExecutionEvent,
  type ExecutionProvider,
  type IsolatedExecutionProviderOptions,
} from "../src/index.js";

const workerFixture = fileURLToPath(new URL("./fixtures/worker.mjs", import.meta.url));

const providers: ExecutionProvider[] = [];

afterEach(async () => {
  await Promise.all(providers.splice(0).map((provider) => provider.close()));
});

function createProvider(
  overrides: Partial<IsolatedExecutionProviderOptions> = {},
): ExecutionProvider {
  const provider = createIsolatedExecutionProvider({
    workerPath: process.execPath,
    workerArgs: [workerFixture],
    startupTimeoutMs: 5_000,
    shutdownTimeoutMs: 1_000,
    cancelGraceMs: 1_000,
    ...overrides,
  });
  providers.push(provider);
  return provider;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function nextEvent(iterator: AsyncIterator<ExecutionEvent>): Promise<ExecutionEvent> {
  const result = await iterator.next();
  if (result.done === true) {
    throw new Error("expected another execution event");
  }
  return result.value;
}

async function drain(events: AsyncIterable<ExecutionEvent>): Promise<{
  events: ExecutionEvent[];
  error: unknown;
}> {
  const collected: ExecutionEvent[] = [];
  try {
    for await (const event of events) {
      collected.push(event);
    }
    return { events: collected, error: undefined };
  } catch (error) {
    return { events: collected, error };
  }
}

describe("isolated execution provider", () => {
  it("handshakes with a worker and returns a unary result", async () => {
    const provider = createProvider();
    const result = await provider.execute({ operation: "unary", input: 21 });
    expect(result).toMatchObject({
      operation: "unary",
      mode: "isolated",
      status: "completed",
      itemCount: 0,
      items: [],
      value: { doubled: 42 },
    });
  });

  it("forwards progress, streamed items, and completion", async () => {
    const provider = createProvider();
    const { events, error } = await drain(provider.stream({ operation: "progress" }));
    expect(error).toBeUndefined();
    expect(events.map((event) => event.type)).toEqual([
      "started",
      "progress",
      "item",
      "progress",
      "item",
      "completed",
    ]);
    expect(events.filter((event) => event.type === "item").map((event) => event.value)).toEqual([
      "a",
      "b",
    ]);
    expect(events.at(-1)).toMatchObject({ type: "completed", itemCount: 2 });
  });

  it("rejects a worker-reported failure with its stable error code", async () => {
    const provider = createProvider();
    const { events, error } = await drain(provider.stream({ operation: "fail" }));
    expect(events.map((event) => event.type)).toEqual(["started", "failed"]);
    expect(error).toMatchObject({ code: "RAKE_EXECUTION_FAILED" });
    expect(events.at(-1)).toMatchObject({
      type: "failed",
      error: { code: "RAKE_EXECUTION_FAILED" },
    });
  });

  it("rejects an incompatible worker protocol version", async () => {
    const provider = createProvider({ env: { RAKE_TEST_PROTOCOL_VERSION: "9.0.0" } });
    await expect(provider.execute({ operation: "echo", input: 1 })).rejects.toMatchObject({
      code: "RAKE_API_VERSION_MISMATCH",
    });
  });

  it("rejects a worker that violates the protocol", async () => {
    const provider = createProvider();
    await expect(provider.execute({ operation: "violate" })).rejects.toMatchObject({
      code: "RAKE_PROTOCOL_INVALID",
    });
  });

  it("rejects an oversized worker message without buffering it", async () => {
    const provider = createProvider({ maxMessageBytes: 1_024 });
    await expect(provider.execute({ operation: "oversized" })).rejects.toMatchObject({
      code: "RAKE_PROTOCOL_INVALID",
    });
  });

  it("reports a crashed worker without leaking stderr content", async () => {
    const provider = createProvider();
    try {
      await provider.execute({ operation: "crash" });
      throw new Error("expected the worker to crash");
    } catch (error) {
      expect(error).toMatchObject({
        code: "RAKE_EXECUTION_FAILED",
        context: { exitCode: 3, stderrBytes: expect.any(Number) },
      });
      const context = (error as { context: Record<string, unknown> }).context;
      expect(context.stderrBytes).toBeGreaterThan(0);
      expect(JSON.stringify(error)).not.toContain("secret");
      expect(JSON.stringify(error)).not.toContain("abc123");
    }
  });

  it("cancels a running worker and cleans up the process", async () => {
    const provider = createProvider();
    const controller = new AbortController();
    const iterator = provider
      .stream({ operation: "slow" }, { signal: controller.signal })
      [Symbol.asyncIterator]();

    expect((await nextEvent(iterator)).type).toBe("started");
    const pending = iterator.next();
    await delay(100);
    controller.abort();

    const cancelled = await pending;
    if (cancelled.done === true) {
      throw new Error("expected a cancellation event");
    }
    expect(cancelled.value).toMatchObject({ type: "cancelled", reason: "aborted" });
    await expect(iterator.next()).rejects.toMatchObject({ code: "RAKE_ABORTED" });

    // The provider is still usable, which requires the prior child to be gone.
    await expect(
      provider.execute({ operation: "echo", input: "after-cancel" }),
    ).resolves.toMatchObject({ value: "after-cancel" });
  });

  it("times out a slow worker and terminates it", async () => {
    const provider = createProvider();
    await expect(provider.execute({ operation: "slow" }, { timeoutMs: 100 })).rejects.toMatchObject(
      { code: "RAKE_TIMEOUT" },
    );
    await expect(provider.execute({ operation: "echo", input: 2 })).resolves.toMatchObject({
      value: 2,
    });
  });

  it("closes an active worker and rejects new work", async () => {
    const provider = createProvider();
    const iterator = provider.stream({ operation: "slow" })[Symbol.asyncIterator]();
    expect((await nextEvent(iterator)).type).toBe("started");
    const pending = iterator.next();
    await delay(100);

    await provider.close();
    const cancelled = await pending;
    if (cancelled.done === true) {
      throw new Error("expected a cancellation event");
    }
    expect(cancelled.value).toMatchObject({ type: "cancelled", reason: "closed" });
    await expect(iterator.next()).rejects.toMatchObject({ code: "RAKE_RUNTIME_CLOSED" });
    await expect(provider.execute({ operation: "echo" })).rejects.toMatchObject({
      code: "RAKE_RUNTIME_CLOSED",
    });
    await expect(provider.close()).resolves.toBeUndefined();
  });

  it("enforces maxResultItems across the worker boundary", async () => {
    const provider = createProvider({ maxResultItems: 3 });
    await expect(
      provider.execute({ operation: "many", input: { count: 5 } }),
    ).rejects.toMatchObject({ code: "RAKE_LIMIT_EXCEEDED" });
  });

  it("reports a worker that cannot be started", async () => {
    const provider = createProvider({
      workerPath: fileURLToPath(new URL("./fixtures/missing-worker.exe", import.meta.url)),
    });
    await expect(provider.execute({ operation: "echo" })).rejects.toMatchObject({
      code: "RAKE_EXECUTION_FAILED",
    });
  });

  it("streams a bounded number of items through execute", async () => {
    const provider = createProvider();
    const result = await provider.execute({
      operation: "echoStream",
      input: { values: [1, 2, 3] },
    });
    expect(result.items).toEqual([1, 2, 3]);
    expect(result.itemCount).toBe(3);
  });

  it("validates provider options", () => {
    expect(() =>
      createIsolatedExecutionProvider({ workerPath: "relative/worker.mjs" }),
    ).toThrowError(expect.objectContaining({ code: "RAKE_CONFIG_INVALID" }));
    expect(() =>
      createIsolatedExecutionProvider({
        workerPath: process.execPath,
        cwd: "relative",
      }),
    ).toThrowError(expect.objectContaining({ code: "RAKE_CONFIG_INVALID" }));
    expect(() =>
      createIsolatedExecutionProvider({
        workerPath: process.execPath,
        maxMessageBytes: 0,
      }),
    ).toThrowError(expect.objectContaining({ code: "RAKE_CONFIG_INVALID" }));
  });

  it("validates requests before spawning a worker", async () => {
    const provider = createProvider();
    await expect(provider.execute({ operation: "bad operation" })).rejects.toMatchObject({
      code: "RAKE_INVALID_INPUT",
    });
  });
});
