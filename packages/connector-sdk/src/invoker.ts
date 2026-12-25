/**
 * Operation invocation contract.
 *
 * Connector packages export typed helpers that accept an `OperationInvoker`.
 * The runtime's source handle implements this interface, so typed helpers never
 * depend on core internals and no circular dependencies are introduced.
 */

export interface InvokeOptions {
  /** Caller cancellation signal. */
  readonly signal?: AbortSignal;
  /** Per-call timeout in milliseconds. */
  readonly timeoutMs?: number;
  /** Correlation id override for tracing. */
  readonly correlationId?: string;
}

export interface OperationInvoker {
  execute(operation: string, input: unknown, options?: InvokeOptions): Promise<unknown>;
  stream(operation: string, input: unknown, options?: InvokeOptions): AsyncIterable<unknown>;
}
