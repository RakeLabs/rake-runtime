import { isRakeError, RakeError } from "@rake/connector-sdk";
import type {
  FlowErrorPolicy,
  FlowOptions,
  FlowStage,
  MapOptions,
  TransformOptions,
  ValidateOptions,
} from "./types.js";

/** Upper bound on `map` concurrency, so a typo cannot spawn unbounded work. */
export const MAX_CONCURRENCY = 1024;

/** Upper bound on one `batch` output array. */
export const MAX_BATCH_SIZE = 100_000;

function aborted(operation: string): RakeError {
  return new RakeError("RAKE_ABORTED", `Flow ${operation} was aborted`, {
    context: { operation },
  });
}

function throwIfAborted(signal: AbortSignal | undefined, operation: string): void {
  if (signal?.aborted === true) {
    throw aborted(operation);
  }
}

function normalizeCallbackError(error: unknown, operation: string, index: number): RakeError {
  if (isRakeError(error)) {
    return error;
  }
  return new RakeError("RAKE_OPERATION_FAILED", `Flow ${operation} callback failed`, {
    cause: error,
    context: { operation, index },
  });
}

function shouldSkip(policy: FlowErrorPolicy | undefined): boolean {
  return policy === "skip";
}

/** Returns true for objects with an async iterator. */
function isAsyncIterable<T>(value: unknown): value is AsyncIterable<T> {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { [Symbol.asyncIterator]?: unknown })[Symbol.asyncIterator] === "function"
  );
}

/** Returns true for arrays, strings, maps, sets, and other sync iterables. */
function isSyncIterable<T>(value: unknown): value is Iterable<T> {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { [Symbol.iterator]?: unknown })[Symbol.iterator] === "function"
  );
}

/**
 * Maps every item through an async callback.
 *
 * With `concurrency > 1`, up to that many callbacks run at once but output
 * order always matches input order. Memory is bounded by `concurrency` results.
 */
export async function* map<T, U>(
  source: AsyncIterable<T>,
  mapper: (item: T, index: number) => U | Promise<U>,
  options: MapOptions = {},
): AsyncGenerator<U, void, undefined> {
  const concurrency = options.concurrency ?? 1;
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > MAX_CONCURRENCY) {
    throw new RakeError(
      "RAKE_INVALID_INPUT",
      `Flow map concurrency must be an integer between 1 and ${String(MAX_CONCURRENCY)}`,
      { context: { concurrency, limit: MAX_CONCURRENCY } },
    );
  }

  const iterator = source[Symbol.asyncIterator]();
  let index = 0;
  let finished = false;

  try {
    while (true) {
      throwIfAborted(options.signal, "map");
      const pending: Array<{
        readonly index: number;
        readonly promise: Promise<U>;
      }> = [];

      while (pending.length < concurrency) {
        const next = await iterator.next();
        if (next.done === true) {
          finished = true;
          break;
        }
        throwIfAborted(options.signal, "map");
        const item = next.value;
        const itemIndex = index;
        index += 1;
        pending.push({
          index: itemIndex,
          promise: Promise.resolve().then(() => mapper(item, itemIndex)),
        });
      }

      if (pending.length === 0) {
        return;
      }

      const settled = await Promise.allSettled(pending.map((entry) => entry.promise));
      for (const [position, result] of settled.entries()) {
        throwIfAborted(options.signal, "map");
        const entry = pending[position];
        if (result.status === "fulfilled") {
          yield result.value;
          continue;
        }
        if (shouldSkip(options.onError)) {
          continue;
        }
        throw normalizeCallbackError(result.reason, "map", entry?.index ?? -1);
      }

      if (finished) {
        return;
      }
    }
  } finally {
    await iterator.return?.();
  }
}

/** Drops items for which `predicate` returns false. */
export async function* filter<T>(
  source: AsyncIterable<T>,
  predicate: (item: T, index: number) => boolean | Promise<boolean>,
  options: TransformOptions = {},
): AsyncGenerator<T, void, undefined> {
  const iterator = source[Symbol.asyncIterator]();
  let index = 0;
  try {
    while (true) {
      throwIfAborted(options.signal, "filter");
      const next = await iterator.next();
      if (next.done === true) {
        return;
      }
      const item = next.value;
      const itemIndex = index;
      index += 1;
      try {
        const keep = await predicate(item, itemIndex);
        throwIfAborted(options.signal, "filter");
        if (keep) {
          yield item;
        }
      } catch (error) {
        if (isRakeError(error) && error.code === "RAKE_ABORTED") {
          throw error;
        }
        if (shouldSkip(options.onError)) {
          continue;
        }
        throw normalizeCallbackError(error, "filter", itemIndex);
      }
    }
  } finally {
    await iterator.return?.();
  }
}

/** Flattens each item into zero or more output values, one item at a time. */
export async function* flatMap<T, U>(
  source: AsyncIterable<T>,
  mapper: (
    item: T,
    index: number,
  ) => Iterable<U> | AsyncIterable<U> | Promise<Iterable<U> | AsyncIterable<U>>,
  options: TransformOptions = {},
): AsyncGenerator<U, void, undefined> {
  const iterator = source[Symbol.asyncIterator]();
  let index = 0;
  try {
    while (true) {
      throwIfAborted(options.signal, "flatMap");
      const next = await iterator.next();
      if (next.done === true) {
        return;
      }
      const item = next.value;
      const itemIndex = index;
      index += 1;

      let expanded: Iterable<U> | AsyncIterable<U>;
      try {
        expanded = await mapper(item, itemIndex);
      } catch (error) {
        if (shouldSkip(options.onError)) {
          continue;
        }
        throw normalizeCallbackError(error, "flatMap", itemIndex);
      }

      if (!isAsyncIterable<U>(expanded) && !isSyncIterable<U>(expanded)) {
        throw new RakeError(
          "RAKE_OPERATION_FAILED",
          "Flow flatMap mapper did not return an iterable",
          { context: { operation: "flatMap", index: itemIndex } },
        );
      }

      for await (const value of expanded) {
        throwIfAborted(options.signal, "flatMap");
        yield value;
      }
    }
  } finally {
    await iterator.return?.();
  }
}

/**
 * Validates every item with a predicate. Invalid items either fail with
 * `RAKE_VALIDATION_FAILED` (default) or are dropped.
 */
export async function* validate<T>(
  source: AsyncIterable<T>,
  validator: (item: T, index: number) => boolean | Promise<boolean>,
  options: ValidateOptions = {},
): AsyncGenerator<T, void, undefined> {
  const iterator = source[Symbol.asyncIterator]();
  let index = 0;
  try {
    while (true) {
      throwIfAborted(options.signal, "validate");
      const next = await iterator.next();
      if (next.done === true) {
        return;
      }
      const item = next.value;
      const itemIndex = index;
      index += 1;

      let valid: boolean;
      try {
        valid = await validator(item, itemIndex);
      } catch (error) {
        if (shouldSkip(options.onError)) {
          continue;
        }
        throw normalizeCallbackError(error, "validate", itemIndex);
      }

      throwIfAborted(options.signal, "validate");
      if (valid) {
        yield item;
        continue;
      }
      if (shouldSkip(options.onInvalid)) {
        continue;
      }
      throw new RakeError(
        "RAKE_VALIDATION_FAILED",
        options.message ?? `Flow validate rejected item at index ${String(itemIndex)}`,
        { context: { operation: "validate", index: itemIndex } },
      );
    }
  } finally {
    await iterator.return?.();
  }
}

/** Groups items into arrays of at most `size`; the final batch may be shorter. */
export async function* batch<T>(
  source: AsyncIterable<T>,
  size: number,
  options: FlowOptions = {},
): AsyncGenerator<readonly T[], void, undefined> {
  if (!Number.isInteger(size) || size < 1 || size > MAX_BATCH_SIZE) {
    throw new RakeError(
      "RAKE_INVALID_INPUT",
      `Flow batch size must be an integer between 1 and ${String(MAX_BATCH_SIZE)}`,
      { context: { size, limit: MAX_BATCH_SIZE } },
    );
  }

  const iterator = source[Symbol.asyncIterator]();
  let buffer: T[] = [];
  try {
    while (true) {
      throwIfAborted(options.signal, "batch");
      const next = await iterator.next();
      if (next.done === true) {
        if (buffer.length > 0) {
          const flush = buffer;
          buffer = [];
          yield flush;
        }
        return;
      }
      buffer.push(next.value);
      if (buffer.length === size) {
        const ready = buffer;
        buffer = [];
        throwIfAborted(options.signal, "batch");
        yield ready;
      }
    }
  } finally {
    await iterator.return?.();
  }
}

/** Composes stages left to right. With no stages the source is returned as-is. */
export function pipeline<T>(source: AsyncIterable<T>): AsyncIterable<T>;
export function pipeline<T, A>(source: AsyncIterable<T>, first: FlowStage<T, A>): AsyncIterable<A>;
export function pipeline<T, A, B>(
  source: AsyncIterable<T>,
  first: FlowStage<T, A>,
  second: FlowStage<A, B>,
): AsyncIterable<B>;
export function pipeline<T, A, B, C>(
  source: AsyncIterable<T>,
  first: FlowStage<T, A>,
  second: FlowStage<A, B>,
  third: FlowStage<B, C>,
): AsyncIterable<C>;
export function pipeline<T, A, B, C, D>(
  source: AsyncIterable<T>,
  first: FlowStage<T, A>,
  second: FlowStage<A, B>,
  third: FlowStage<B, C>,
  fourth: FlowStage<C, D>,
): AsyncIterable<D>;
export function pipeline<T>(
  source: AsyncIterable<T>,
  ...stages: readonly FlowStage<unknown, unknown>[]
): AsyncIterable<unknown> {
  return stages.reduce<AsyncIterable<unknown>>((current, stage) => stage(current), source);
}
