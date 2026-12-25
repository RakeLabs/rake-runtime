import { RakeError } from "@rake/connector-sdk";
import { describe, expect, it } from "vitest";
import { type FlowSink, map, writeToSink } from "../src/index.js";
import { expectCode, fromArray } from "./helpers.js";

interface RecordingSink {
  readonly items: number[];
  closes: number;
}

function recordingSink(
  overrides: {
    write?: (item: number) => void | Promise<void>;
    close?: () => void | Promise<void>;
  } = {},
): { state: RecordingSink; sink: FlowSink<number> } {
  const state: RecordingSink = { items: [], closes: 0 };
  return {
    state,
    sink: {
      async write(item: number): Promise<void> {
        await overrides.write?.(item);
        state.items.push(item);
      },
      async close(): Promise<void> {
        state.closes += 1;
        await overrides.close?.();
      },
    },
  };
}

describe("writeToSink", () => {
  it("writes every item, closes once, and returns the count", async () => {
    const { sink, state } = recordingSink();
    const count = await writeToSink(fromArray([1, 2, 3]), sink);
    expect(count).toBe(3);
    expect(state.items).toEqual([1, 2, 3]);
    expect(state.closes).toBe(1);
  });

  it("closes the sink and wraps a write failure", async () => {
    const { sink, state } = recordingSink({
      write: (item) => {
        if (item === 2) {
          throw new Error("disk full");
        }
      },
    });
    await expectCode(() => writeToSink(fromArray([1, 2, 3]), sink), "RAKE_OPERATION_FAILED");
    expect(state.items).toEqual([1]);
    expect(state.closes).toBe(1);
  });

  it("preserves a RakeError thrown by the sink", async () => {
    const failure = new RakeError("RAKE_LIMIT_EXCEEDED", "too much");
    const { sink, state } = recordingSink({
      write: () => {
        throw failure;
      },
    });
    try {
      await writeToSink(fromArray([1]), sink);
      throw new Error("expected rejection");
    } catch (error) {
      expect(error).toBe(failure);
    }
    expect(state.closes).toBe(1);
  });

  it("closes the sink on caller abort", async () => {
    const controller = new AbortController();
    const { sink, state } = recordingSink({
      write: () => {
        controller.abort();
      },
    });
    await expectCode(
      () => writeToSink(fromArray([1, 2]), sink, { signal: controller.signal }),
      "RAKE_ABORTED",
    );
    expect(state.items).toEqual([1]);
    expect(state.closes).toBe(1);
  });

  it("reports a close failure on the success path", async () => {
    const { sink } = recordingSink({
      close: () => {
        throw new Error("close failed");
      },
    });
    try {
      await writeToSink(fromArray([1]), sink);
      throw new Error("expected rejection");
    } catch (error) {
      expect(error).toBeInstanceOf(RakeError);
      const rakeError = error as RakeError;
      expect(rakeError.code).toBe("RAKE_OPERATION_FAILED");
      expect(rakeError.message).toBe("Flow sink close failed");
      expect(rakeError.context).toEqual({ operation: "sink", phase: "close" });
    }
  });

  it("does not read or write when already aborted, but closes both ends", async () => {
    const controller = new AbortController();
    controller.abort();
    let pulls = 0;
    let upstreamClosed = false;
    const source: AsyncIterable<number> = {
      [Symbol.asyncIterator](): AsyncIterator<number> {
        return {
          next: async () => {
            pulls += 1;
            return { done: false, value: 1 };
          },
          return: async () => {
            upstreamClosed = true;
            return { done: true, value: undefined };
          },
        };
      },
    };
    const { sink, state } = recordingSink();
    await expectCode(
      () => writeToSink(source, sink, { signal: controller.signal }),
      "RAKE_ABORTED",
    );
    expect(pulls).toBe(0);
    expect(upstreamClosed).toBe(true);
    expect(state.items).toEqual([]);
    expect(state.closes).toBe(1);
  });

  it("does not mask an upstream failure with a close failure", async () => {
    const { sink } = recordingSink({
      write: () => {
        throw new Error("write failed");
      },
      close: () => {
        throw new Error("close failed");
      },
    });
    try {
      await writeToSink(fromArray([1]), sink);
      throw new Error("expected rejection");
    } catch (error) {
      expect(error).toBeInstanceOf(RakeError);
      expect((error as RakeError).message).toBe("Flow sink write failed");
      expect(((error as RakeError).cause as Error).message).toBe("write failed");
    }
  });

  it("closes the upstream stream when the sink fails", async () => {
    let cleaned = false;
    async function* source(): AsyncGenerator<number, void, undefined> {
      try {
        yield 1;
        yield 2;
      } finally {
        cleaned = true;
      }
    }
    const { sink } = recordingSink({
      write: (item) => {
        if (item === 1) {
          throw new Error("stop");
        }
      },
    });
    await expectCode(
      () =>
        writeToSink(
          map(source(), (value) => value),
          sink,
        ),
      "RAKE_OPERATION_FAILED",
    );
    expect(cleaned).toBe(true);
  });
});
