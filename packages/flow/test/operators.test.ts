import { RakeError } from "@rake/connector-sdk";
import { describe, expect, it } from "vitest";
import { batch, filter, flatMap, map, MAX_CONCURRENCY, pipeline, validate } from "../src/index.js";
import { collect, deferred, expectCode, fromArray, tick } from "./helpers.js";

describe("flow map", () => {
  it("maps sequentially and passes the input index", async () => {
    const seen: number[] = [];
    const result = await collect(
      map(fromArray([10, 20, 30]), (value, index) => {
        seen.push(index);
        return value + index;
      }),
    );
    expect(result).toEqual([10, 21, 32]);
    expect(seen).toEqual([0, 1, 2]);
  });

  it("runs at most the configured concurrency and preserves input order", async () => {
    const gates = [deferred<void>(), deferred<void>()];
    let started = 0;
    const iterator = map(
      fromArray([1, 2, 3]),
      async (value) => {
        started += 1;
        const gate = gates[value - 1];
        if (gate !== undefined) {
          await gate.promise;
        }
        return value * 10;
      },
      { concurrency: 2 },
    )[Symbol.asyncIterator]();

    const first = iterator.next();
    await tick();
    expect(started).toBe(2);

    // Complete the second item first; output order must still be 1, 2, 3.
    gates[1]?.resolve();
    await tick();
    gates[0]?.resolve();

    expect(await first).toEqual({ value: 10, done: false });
    expect(await iterator.next()).toEqual({ value: 20, done: false });

    const third = iterator.next();
    await tick();
    expect(started).toBe(3);
    expect(await third).toEqual({ value: 30, done: false });
    expect(await iterator.next()).toEqual({ value: undefined, done: true });
  });

  it("skips mapper failures when onError is skip", async () => {
    const result = await collect(
      map(
        fromArray([1, 2, 3]),
        (value) => {
          if (value === 2) {
            throw new Error("boom");
          }
          return value;
        },
        { onError: "skip" },
      ),
    );
    expect(result).toEqual([1, 3]);
  });

  it("fails with the mapper error by default", async () => {
    await expectCode(
      () =>
        collect(
          map(fromArray([1]), () => {
            throw new RakeError("RAKE_INVALID_INPUT", "bad item");
          }),
        ),
      "RAKE_INVALID_INPUT",
    );
  });

  it("wraps unknown mapper failures without exposing the item", async () => {
    try {
      await collect(
        map(fromArray([{ secret: "value" }]), () => {
          throw new Error("boom");
        }),
      );
      throw new Error("expected rejection");
    } catch (error) {
      expect(error).toBeInstanceOf(RakeError);
      const rake = error as RakeError;
      expect(rake.code).toBe("RAKE_OPERATION_FAILED");
      expect(rake.context).toEqual({ operation: "map", index: 0 });
      expect(JSON.stringify(rake.context)).not.toContain("secret");
    }
  });

  it("rejects invalid concurrency", async () => {
    for (const concurrency of [0, -1, 1.5, MAX_CONCURRENCY + 1]) {
      await expectCode(
        () => collect(map(fromArray([1]), (value) => value, { concurrency })),
        "RAKE_INVALID_INPUT",
      );
    }
  });
});

describe("flow filter", () => {
  it("keeps matching items and passes the index", async () => {
    const result = await collect(
      filter(fromArray([1, 2, 3, 4]), async (value, index) => value % 2 === 0 && index > 0),
    );
    expect(result).toEqual([2, 4]);
  });

  it("skips predicate failures when configured", async () => {
    const result = await collect(
      filter(
        fromArray([1, 2, 3]),
        (value) => {
          if (value === 2) {
            throw new Error("boom");
          }
          return true;
        },
        { onError: "skip" },
      ),
    );
    expect(result).toEqual([1, 3]);
  });
});

describe("flow flatMap", () => {
  it("expands sync and async results", async () => {
    const result = await collect(
      flatMap(fromArray([1, 2, 3]), async (value) =>
        value === 2
          ? [value, value]
          : (async function* () {
              yield value;
            })(),
      ),
    );
    expect(result).toEqual([1, 2, 2, 3]);
  });

  it("rejects a mapper that does not return an iterable", async () => {
    await expectCode(
      () => collect(flatMap(fromArray([1]), () => 42 as unknown as readonly number[])),
      "RAKE_OPERATION_FAILED",
    );
  });

  it("skips mapper failures when configured", async () => {
    const result = await collect(
      flatMap(
        fromArray([1, 2]),
        async (value) => {
          if (value === 1) {
            throw new Error("boom");
          }
          return [value];
        },
        { onError: "skip" },
      ),
    );
    expect(result).toEqual([2]);
  });
});

describe("flow validate", () => {
  it("passes valid items through", async () => {
    expect(await collect(validate(fromArray([1, 2]), (value) => value > 0))).toEqual([1, 2]);
  });

  it("fails invalid items by default", async () => {
    await expectCode(
      () => collect(validate(fromArray([1, -1]), (value) => value > 0)),
      "RAKE_VALIDATION_FAILED",
    );
  });

  it("uses a custom message and skips when configured", async () => {
    try {
      await collect(validate(fromArray([1]), () => false, { message: "amount must be positive" }));
      throw new Error("expected rejection");
    } catch (error) {
      expect(error).toBeInstanceOf(RakeError);
      expect((error as RakeError).message).toBe("amount must be positive");
    }
    expect(
      await collect(validate(fromArray([1, 2]), (value) => value > 1, { onInvalid: "skip" })),
    ).toEqual([2]);
  });

  it("skips validator failures when configured", async () => {
    expect(
      await collect(
        validate(
          fromArray([1, 2]),
          (value) => {
            if (value === 1) {
              throw new Error("boom");
            }
            return true;
          },
          { onError: "skip" },
        ),
      ),
    ).toEqual([2]);
  });
});

describe("flow batch", () => {
  it("groups items and flushes the remainder", async () => {
    expect(await collect(batch(fromArray([1, 2, 3, 4, 5]), 2))).toEqual([[1, 2], [3, 4], [5]]);
    expect(await collect(batch(fromArray([]), 3))).toEqual([]);
    expect(await collect(batch(fromArray([1]), 3))).toEqual([[1]]);
  });

  it("rejects invalid sizes", async () => {
    for (const size of [0, -1, 1.5]) {
      await expectCode(() => collect(batch(fromArray([1]), size)), "RAKE_INVALID_INPUT");
    }
  });
});

describe("flow cancellation and cleanup", () => {
  it("propagates aborts and closes the upstream iterator", async () => {
    let cleaned = false;
    const controller = new AbortController();
    async function* source(): AsyncGenerator<number, void, undefined> {
      try {
        yield 1;
        yield 2;
      } finally {
        cleaned = true;
      }
    }
    const seen: number[] = [];
    await expectCode(async () => {
      for await (const value of map(
        source(),
        (item) => {
          if (item === 2) {
            controller.abort();
          }
          return item;
        },
        { signal: controller.signal },
      )) {
        seen.push(value);
      }
    }, "RAKE_ABORTED");
    expect(seen).toEqual([1]);
    expect(cleaned).toBe(true);
  });

  it("fails before reading when the signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    let started = false;
    async function* source(): AsyncGenerator<number, void, undefined> {
      started = true;
      yield 1;
    }
    await expectCode(
      () => collect(map(source(), (value) => value, { signal: controller.signal })),
      "RAKE_ABORTED",
    );
    expect(started).toBe(false);
  });

  it("closes the upstream iterator when the consumer stops early", async () => {
    let cleaned = false;
    async function* source(): AsyncGenerator<number, void, undefined> {
      try {
        while (true) {
          yield 1;
        }
      } finally {
        cleaned = true;
      }
    }
    for await (const value of pipeline(source(), (items) => map(items, (x) => x))) {
      expect(value).toBe(1);
      break;
    }
    expect(cleaned).toBe(true);
  });
});

describe("flow backpressure", () => {
  it("pulls one upstream item per consumed item at concurrency 1", async () => {
    let produced = 0;
    let consumed = 0;
    async function* source(): AsyncGenerator<number, void, undefined> {
      for (let value = 0; value < 10_000; value += 1) {
        produced += 1;
        yield value;
      }
    }

    const iterator = map(source(), (value) => value * 2)[Symbol.asyncIterator]();
    try {
      for (let index = 0; index < 5; index += 1) {
        const next = await iterator.next();
        consumed += 1;
        expect(next).toEqual({ value: index * 2, done: false });
        // The source must never run ahead of the consumer.
        expect(produced).toBe(consumed);
      }
    } finally {
      await iterator.return?.();
    }
  });

  it("pulls exactly one batch worth of items per consumed batch", async () => {
    let produced = 0;
    async function* source(): AsyncGenerator<number, void, undefined> {
      for (let value = 0; value < 10_000; value += 1) {
        produced += 1;
        yield value;
      }
    }

    const iterator = batch(source(), 10)[Symbol.asyncIterator]();
    try {
      for (let index = 0; index < 3; index += 1) {
        const next = await iterator.next();
        expect(next.done).toBe(false);
        expect(next.value).toHaveLength(10);
        // One output batch reads one batch of input, not the whole source.
        expect(produced).toBe((index + 1) * 10);
      }
    } finally {
      await iterator.return?.();
    }
  });
});

describe("flow pipeline", () => {
  it("composes stages in order", async () => {
    const stages = [
      (items: AsyncIterable<number>) => filter(items, (value) => value % 2 === 0),
      (items: AsyncIterable<number>) => map(items, (value) => value * 10),
      (items: AsyncIterable<number>) => batch(items, 2),
    ] as const;
    const result = await collect(
      pipeline(fromArray([1, 2, 3, 4, 5]), stages[0], stages[1], stages[2]),
    );
    expect(result).toEqual([[20, 40]]);
  });

  it("returns the source when there are no stages", async () => {
    expect(await collect(pipeline(fromArray([1, 2])))).toEqual([1, 2]);
  });
});
