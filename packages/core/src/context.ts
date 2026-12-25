import {
  type ConnectorContext,
  type InvokeOptions,
  type OperationContext,
  RakeError,
} from "@rake/connector-sdk";

/** Combines zero or more abort signals into one. */
export function combineSignals(signals: readonly (AbortSignal | undefined)[]): AbortSignal {
  const active = signals.filter((signal): signal is AbortSignal => signal !== undefined);
  const [first, second, ...rest] = active;
  if (first === undefined) {
    return new AbortController().signal;
  }
  if (second === undefined) {
    return first;
  }
  return AbortSignal.any([first, second, ...rest]);
}

export interface OperationContextHandle {
  readonly context: OperationContext;
  /** Builds the correct error for the current abort state. */
  toError(): RakeError;
}

export interface CreateOperationContextInput {
  readonly base: ConnectorContext;
  readonly operation: string;
  readonly options: InvokeOptions | undefined;
  readonly defaultTimeoutMs: number | undefined;
}

/** Builds an operation context with combined cancellation and deadline. */
export function createOperationContext(input: CreateOperationContextInput): OperationContextHandle {
  const timeoutMs = input.options?.timeoutMs ?? input.defaultTimeoutMs;
  const timeoutSignal = timeoutMs === undefined ? undefined : AbortSignal.timeout(timeoutMs);
  const signal = combineSignals([input.base.signal, input.options?.signal, timeoutSignal]);
  const deadline = timeoutMs === undefined ? undefined : Date.now() + timeoutMs;
  const correlationId = input.options?.correlationId ?? input.base.correlationId;

  const context: OperationContext = {
    ...input.base,
    signal,
    correlationId,
    operation: input.operation,
    deadline,
  };

  return {
    context,
    toError: () => {
      if (timeoutSignal?.aborted === true) {
        return new RakeError(
          "RAKE_TIMEOUT",
          `Operation "${input.operation}" on source "${input.base.sourceName}" timed out after ${String(timeoutMs)}ms`,
          { context: { source: input.base.sourceName, operation: input.operation, timeoutMs } },
        );
      }
      return new RakeError(
        "RAKE_ABORTED",
        `Operation "${input.operation}" on source "${input.base.sourceName}" was aborted`,
        { context: { source: input.base.sourceName, operation: input.operation } },
      );
    },
  };
}

/**
 * Races a promise against the context's cancellation signal so callers are not
 * blocked by a connector that ignores cancellation. The connector is still
 * expected to honour the signal and release its own resources.
 */
export function abortable<T>(promise: Promise<T>, handle: OperationContextHandle): Promise<T> {
  const { signal } = handle.context;
  if (signal.aborted) {
    return Promise.reject(handle.toError());
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(handle.toError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}
