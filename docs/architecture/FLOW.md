# Flow

Status: **implemented** in `@rake/flow`. Flows are lazy, cancellable, bounded
transforms over `AsyncIterable`. They are deliberately not a scheduler,
orchestrator, or ETL engine.

## Principle

A flow is a pull-based `AsyncIterable` pipeline. Each stage reads the next
upstream item only when its consumer asks, so a slow sink applies backpressure
all the way to the source. Closing the consumer calls the upstream iterator's
`return()`, which releases connector streams. No stage buffers more than its
documented bound.

```ts
type Flow<T> = AsyncIterable<T>;
type FlowStage<I, O> = (source: Flow<I>) => Flow<O>;
```

## Package

| File | Contents |
| --- | --- |
| `types.ts` | `Flow`, `FlowStage`, `FlowOptions`, `TransformOptions`, `MapOptions`, `ValidateOptions`, `FlowSink` |
| `operators.ts` | `map`, `filter`, `flatMap`, `validate`, `batch`, `pipeline`, limits |
| `sink.ts` | `writeToSink` with exactly-once close |
| `index.ts` | Public exports |

## Usage

```ts
import { batch, filter, map, pipeline, validate, writeToSink } from "@rake/flow";

async function* source(): AsyncGenerator<Order> {
  // In a real pipeline this would be a connector's streamed read.
  for await (const order of connectorStream) {
    yield order;
  }
}

const flow = pipeline(
  source(),
  (items) => filter(items, (order) => order.amount > 0),
  (items) => validate(items, (order) => Number.isFinite(order.amount)),
  (items) => map(items, enrich, { concurrency: 4 }),
  (items) => batch(items, 500),
);

const written = await writeToSink(flow, {
  async write(batch) {
    await sink.writeAll(batch);
  },
  async close() {
    await sink.flush();
  },
});
```

## Operators

### `map(source, mapper, options?)`

Runs up to `options.concurrency` mapper calls at once (default `1`, maximum
`MAX_CONCURRENCY = 1024`). Output order always matches input order.

The implementation fills a window of `concurrency` calls, awaits the whole
window with `Promise.allSettled`, then yields the results in order. This bounds
memory but is not a sliding queue: one slow call delays the rest of its window.
`onError: "skip"` drops failed items; the default `fail` throws a typed error.
The item value is not placed in error context.

### `filter(source, predicate, options?)`

Keeps items for which the predicate resolves truthy. `onError: "skip"` drops an
item whose predicate throws; `fail` (default) stops the flow.

### `flatMap(source, mapper, options?)`

Expands each item into a sync or async iterable, one input item at a time. A
mapper that returns a non-iterable fails with `RAKE_OPERATION_FAILED`.

### `validate(source, validator, options?)`

Keeps items that pass. Rejected items fail with `RAKE_VALIDATION_FAILED` by
default, or are dropped with `onInvalid: "skip"`. `onError` controls what
happens when the validator itself throws. `message` customizes the failure
message. Item values are never included in errors.

### `batch(source, size, options?)`

Groups items into `readonly T[]` of at most `size`; the final batch may be
shorter. `size` must be an integer from 1 to `MAX_BATCH_SIZE = 100_000`. Memory is
bounded by one batch.

### `pipeline(source, ...stages)`

Composes stages left to right with overloads for up to four stages. With no
stages it returns the source unchanged.

### `writeToSink(source, sink, options?)`

Consumes the flow and returns the number of written items. `sink.close()` is
called exactly once on success, write failure, or cancellation. A close failure
on the success path is reported; on a failure path the original error wins so
the cause is not masked. A sink write or close failure becomes
`RAKE_OPERATION_FAILED` unless it is already a `RakeError`.

## Cancellation and cleanup

Every operator accepts `signal?: AbortSignal`. When it is aborted:

- the stage stops before requesting the next item and throws `RAKE_ABORTED`;
- the upstream iterator's `return()` runs in a `finally` block;
- `writeToSink` still calls `sink.close()` exactly once.

Cancellation is cooperative. A callback that ignores the signal can delay the
stage until it settles; Rake does not run user callbacks in a separate killable
context.

Consumers can stop early by breaking out of `for await` or calling the
iterator's `return()`; the upstream stream is closed.

## Error policy summary

| Stage | Callback throws | Item rejected |
| --- | --- | --- |
| `map` | `onError`: `fail` (default) or `skip` | n/a |
| `filter` | `onError`: `fail` or `skip` | n/a (false = drop) |
| `flatMap` | `onError`: `fail` or `skip` | n/a |
| `validate` | `onError`: `fail` or `skip` | `onInvalid`: `fail` (default) or `skip` |

`RakeError` instances thrown by callbacks pass through unchanged.

## Limits and non-goals

- No joins, stateful windows, retries, scheduling, or persistence.
- No format conversion; use a query or connector operation for formats that have
  a tested implementation.
- No normalized type system: values are `unknown`/generic and callbacks own
  their validation.
- No unbounded fan-out; `map` concurrency and batch size are capped.
- Not a replacement for a general ETL/orchestration engine.
