import { describe, expect, it } from "vitest";
import {
  createEmbeddedExecutionProvider,
  type ExecutionEvent,
  type ExecutionHandlerContext,
  type ExecutionProvider,
} from "../src/index.js";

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

function streamingProvider(): ExecutionProvider {
  return createEmbeddedExecutionProvider({
    handlers: {
      echo: { streaming: false, handler: (input) => input },
      unary: { streaming: false, handler: (input) => ({ doubled: Number(input) * 2 }) },
      count: {
        streaming: true,
        async *handler(input) {
          const total = Number(input);
          for (let index = 0; index < total; index += 1) {
            yield index;
          }
        },
      },
      progress: {
        streaming: true,
        async *handler(_input, context) {
          context.progress(1, 2);
          yield "a";
          context.progress(2, 2);
          yield "b";
        },
      },
      forever: {
        streaming: true,
        async *handler(_input, context) {
          yield 1;
          await new Promise<void>((resolve) => {
            if (context.signal.aborted) {
              resolve();
              return;
            }
            context.signal.addEventListener("abort", () => resolve(), { once: true });
          });
        },
      },
      explode: {
        streaming: false,
        handler: () => {
          throw new Error("boom");
        },
      },
      notStreaming: {
        streaming: true,
        handler: () => 42,
      },
      hang: {
        streaming: false,
        handler: () => new Promise(() => undefined),
      },
      limited: {
        streaming: true,
        async *handler() {
          for (let index = 0; index < 5; index += 1) {
            yield index;
          }
        },
      },
    },
  });
}

describe("embedded execution provider", () => {
  it("runs a unary handler and reports a completed result", async () => {
    const provider = streamingProvider();
    try {
      const result = await provider.execute({ operation: "unary", input: 21 });
      expect(result).toMatchObject({
        operation: "unary",
        mode: "embedded",
        status: "completed",
        itemCount: 0,
        items: [],
        value: { doubled: 42 },
      });
      expect(result.durationMs).toBeGreaterThanOrEqual(0);
      expect(result.executionId.length).toBeGreaterThan(0);
    } finally {
      await provider.close();
    }
  });

  it("streams lifecycle events for a streaming handler", async () => {
    const provider = streamingProvider();
    try {
      const events: ExecutionEvent[] = [];
      for await (const event of provider.stream({ operation: "count", input: 3 })) {
        events.push(event);
      }
      expect(events.map((event) => event.type)).toEqual([
        "started",
        "item",
        "item",
        "item",
        "completed",
      ]);
      expect(events.filter((event) => event.type === "item").map((event) => event.value)).toEqual([
        0, 1, 2,
      ]);
      const completed = events.at(-1);
      expect(completed).toMatchObject({ type: "completed", itemCount: 3 });
    } finally {
      await provider.close();
    }
  });

  it("collects streamed items under a bound for execute", async () => {
    const provider = streamingProvider();
    try {
      const result = await provider.execute({ operation: "count", input: 4 });
      expect(result.items).toEqual([0, 1, 2, 3]);
      expect(result.itemCount).toBe(4);
    } finally {
      await provider.close();
    }
  });

  it("forwards best-effort progress before items", async () => {
    const provider = streamingProvider();
    try {
      const { events } = await drain(provider.stream({ operation: "progress" }));
      const progress = events.filter((event) => event.type === "progress");
      expect(progress).toEqual([
        { type: "progress", executionId: expect.any(String), completed: 1, total: 2 },
        { type: "progress", executionId: expect.any(String), completed: 2, total: 2 },
      ]);
      expect(progress[0]).toBeDefined();
    } finally {
      await provider.close();
    }
  });

  it("turns a thrown handler error into RAKE_EXECUTION_FAILED", async () => {
    const provider = streamingProvider();
    try {
      const { events, error } = await drain(provider.stream({ operation: "explode" }));
      expect(events.map((event) => event.type)).toEqual(["started", "failed"]);
      expect(error).toMatchObject({ code: "RAKE_EXECUTION_FAILED" });
      const failed = events.at(-1);
      expect(failed).toMatchObject({ type: "failed", error: { code: "RAKE_EXECUTION_FAILED" } });
      expect(JSON.stringify(failed)).not.toContain("boom");
    } finally {
      await provider.close();
    }
  });

  it("rejects a streaming handler that does not return an async iterable", async () => {
    const provider = streamingProvider();
    try {
      await expect(provider.execute({ operation: "notStreaming" })).rejects.toMatchObject({
        code: "RAKE_EXECUTION_FAILED",
      });
    } finally {
      await provider.close();
    }
  });

  it("rejects unknown operations without starting the handler", async () => {
    const provider = streamingProvider();
    try {
      await expect(provider.execute({ operation: "missing" })).rejects.toMatchObject({
        code: "RAKE_OPERATION_UNSUPPORTED",
      });
    } finally {
      await provider.close();
    }
  });

  it("enforces maxResultItems in execute", async () => {
    const provider = createEmbeddedExecutionProvider({
      maxResultItems: 3,
      handlers: {
        limited: {
          streaming: true,
          async *handler() {
            for (let index = 0; index < 5; index += 1) {
              yield index;
            }
          },
        },
      },
    });
    try {
      await expect(provider.execute({ operation: "limited" })).rejects.toMatchObject({
        code: "RAKE_LIMIT_EXCEEDED",
      });
    } finally {
      await provider.close();
    }
  });

  it("aborts a streaming run and reports a cancelled event", async () => {
    const provider = streamingProvider();
    try {
      const controller = new AbortController();
      const iterator = provider
        .stream({ operation: "forever" }, { signal: controller.signal })
        [Symbol.asyncIterator]();
      expect((await nextEvent(iterator)).type).toBe("started");
      expect(await nextEvent(iterator)).toMatchObject({ type: "item", value: 1 });

      controller.abort();
      expect(await nextEvent(iterator)).toMatchObject({ type: "cancelled", reason: "aborted" });
      await expect(iterator.next()).rejects.toMatchObject({ code: "RAKE_ABORTED" });
    } finally {
      await provider.close();
    }
  });

  it("rejects an already-aborted run as cancelled", async () => {
    const provider = streamingProvider();
    try {
      const controller = new AbortController();
      controller.abort();
      const { events, error } = await drain(
        provider.stream({ operation: "count", input: 2 }, { signal: controller.signal }),
      );
      expect(events.map((event) => event.type)).toEqual(["started", "cancelled"]);
      expect(error).toMatchObject({ code: "RAKE_ABORTED" });
    } finally {
      await provider.close();
    }
  });

  it("times out a handler that ignores cancellation", async () => {
    const provider = streamingProvider();
    try {
      await expect(
        provider.execute({ operation: "hang" }, { timeoutMs: 25 }),
      ).rejects.toMatchObject({ code: "RAKE_TIMEOUT" });
    } finally {
      await provider.close();
    }
  });

  it("rejects deadlines beyond the supported horizon", async () => {
    const provider = streamingProvider();
    try {
      await expect(
        provider.execute({ operation: "echo", input: 1, deadline: Date.now() + 3 * 86_400_000 }),
      ).rejects.toMatchObject({ code: "RAKE_INVALID_INPUT" });
    } finally {
      await provider.close();
    }
  });

  it("closes an active run and then rejects new work", async () => {
    let resolveStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      resolveStarted = resolve;
    });
    const ownProvider = createEmbeddedExecutionProvider({
      handlers: {
        wait: {
          streaming: true,
          async *handler(_input, context: ExecutionHandlerContext) {
            resolveStarted?.();
            yield 1;
            await new Promise<void>((resolve) => {
              context.signal.addEventListener("abort", () => resolve(), { once: true });
            });
          },
        },
      },
    });

    const running = ownProvider.execute({ operation: "wait" });
    await started;
    await ownProvider.close();
    await expect(running).rejects.toMatchObject({ code: "RAKE_RUNTIME_CLOSED" });
    await expect(ownProvider.execute({ operation: "wait" })).rejects.toMatchObject({
      code: "RAKE_RUNTIME_CLOSED",
    });
    await expect(ownProvider.close()).resolves.toBeUndefined();
  });

  it("validates handler registration", () => {
    expect(() =>
      createEmbeddedExecutionProvider({
        handlers: { "9 bad": { streaming: false, handler: () => 1 } },
      }),
    ).toThrowError(expect.objectContaining({ code: "RAKE_CONFIG_INVALID" }));
    expect(() =>
      createEmbeddedExecutionProvider({
        handlers: { ok: { streaming: false, handler: 42 as unknown as () => number } },
      }),
    ).toThrowError(expect.objectContaining({ code: "RAKE_CONFIG_INVALID" }));
  });
});
