/**
 * Public flow contracts.
 *
 * A flow is an `AsyncIterable` pipeline. Stages are lazy, pull-based, and never
 * buffer more than their documented bound. Cancellation is cooperative through
 * an `AbortSignal`; closing the consumer calls `return()` on the upstream
 * iterator, which releases connector streams.
 */

/** An asynchronous stream of values. */
export type Flow<T> = AsyncIterable<T>;

/** A reusable transform from one stream to another. */
export type FlowStage<I, O> = (source: Flow<I>) => Flow<O>;

/** How a stage reacts when a callback throws for one item. */
export type FlowErrorPolicy = "fail" | "skip";

/** Shared cancellation for every flow stage. */
export interface FlowOptions {
  /** Aborts the stage with `RAKE_ABORTED` when signalled. */
  readonly signal?: AbortSignal;
}

/** Options common to per-item callbacks. */
export interface TransformOptions extends FlowOptions {
  /**
   * `fail` (default) stops the stream with the callback error. `skip` drops the
   * item and continues. The item itself is never placed in error context.
   */
  readonly onError?: FlowErrorPolicy;
}

/** Options for `map`. */
export interface MapOptions extends TransformOptions {
  /**
   * Maximum mapper calls in flight. Defaults to `1`, is bounded to
   * `MAX_CONCURRENCY`, and preserves input order in the output.
   */
  readonly concurrency?: number;
}

/** Options for `validate`. */
export interface ValidateOptions extends TransformOptions {
  /** `fail` (default) throws `RAKE_VALIDATION_FAILED`; `skip` drops the item. */
  readonly onInvalid?: FlowErrorPolicy;
  /** Optional developer-supplied message used in the failure. */
  readonly message?: string;
}

/** A destination that consumes a flow and can release resources. */
export interface FlowSink<T> {
  write(item: T): void | Promise<void>;
  /** Called exactly once on success, failure, or cancellation. */
  close?(): void | Promise<void>;
}
