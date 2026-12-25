import {
  isRakeError,
  type Logger,
  RakeError,
  silentLogger,
  type SerializedRakeError,
} from "@rake/connector-sdk";
import type {
  ExecutionCancelReason,
  ExecutionEvent,
  ExecutionMode,
  ExecutionOptions,
  ExecutionRequest,
  ExecutionResult,
} from "./types.js";

/** Default bound applied by `execute` when it collects streamed items. */
export const DEFAULT_MAX_RESULT_ITEMS = 10_000;

const MAX_DEADLINE_MS = 24 * 60 * 60 * 1000;
const MAX_OPERATION_LENGTH = 256;

/** Validates an execution request before any work starts. */
export function validateRequest(request: ExecutionRequest): void {
  const operation = request.operation;
  if (
    typeof operation !== "string" ||
    operation.length === 0 ||
    operation.length > MAX_OPERATION_LENGTH ||
    !/^[a-z][a-z0-9._-]*$/i.test(operation)
  ) {
    throw new RakeError("RAKE_INVALID_INPUT", "Invalid execution operation name", {
      context: {
        operation: typeof operation === "string" ? operation.slice(0, 64) : typeof operation,
      },
    });
  }
  if (request.executionId !== undefined && request.executionId.length === 0) {
    throw new RakeError("RAKE_INVALID_INPUT", "executionId must not be empty");
  }
  if (request.deadline !== undefined && !Number.isFinite(request.deadline)) {
    throw new RakeError("RAKE_INVALID_INPUT", "Execution deadline must be finite", {
      context: { operation },
    });
  }
}

/** Validates a positive integer option with an upper bound. */
export function positiveInteger(value: number, name: string, max: number): number {
  if (!Number.isInteger(value) || value < 1 || value > max) {
    throw new RakeError(
      "RAKE_CONFIG_INVALID",
      `${name} must be an integer between 1 and ${String(max)}`,
      { context: { option: name, value, limit: max } },
    );
  }
  return value;
}

export function resolveLogger(logger: Logger | undefined): Logger {
  return logger ?? silentLogger;
}

export interface ExecutionHandle {
  readonly executionId: string;
  readonly operation: string;
  readonly startedAt: number;
  readonly deadline: number | undefined;
  readonly signal: AbortSignal;
  readonly logger: Logger;
  readonly timedOut: boolean;
  readonly closed: boolean;
  cancelReason(): ExecutionCancelReason;
  cancellationError(): RakeError;
  dispose(): void;
  markClosed(): void;
}

export interface CreateExecutionHandleInput {
  readonly request: ExecutionRequest;
  readonly options: ExecutionOptions;
  readonly executionId: string;
  readonly defaultTimeoutMs: number | undefined;
  readonly logger: Logger;
  readonly upstreamSignal: AbortSignal;
}

function combineSignals(signals: readonly (AbortSignal | undefined)[]): AbortSignal {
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

/** Builds a run handle with combined cancellation, deadline, and timeout. */
export function createExecutionHandle(input: CreateExecutionHandleInput): ExecutionHandle {
  const { request, options } = input;
  const timeoutMs = options.timeoutMs ?? input.defaultTimeoutMs;
  let timedOut = false;
  let closed = false;
  const controller = new AbortController();

  let deadline = request.deadline;
  if (timeoutMs !== undefined) {
    const timed = Date.now() + timeoutMs;
    deadline = deadline === undefined ? timed : Math.min(deadline, timed);
  }
  if (deadline !== undefined && deadline - Date.now() > MAX_DEADLINE_MS) {
    throw new RakeError("RAKE_INVALID_INPUT", "Execution deadline is too far in the future", {
      context: { operation: request.operation },
    });
  }

  let timer: NodeJS.Timeout | undefined;
  if (deadline !== undefined) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      timedOut = true;
      controller.abort();
    } else {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, remaining);
      timer.unref();
    }
  }

  const signal = combineSignals([input.upstreamSignal, options.signal, controller.signal]);

  const cancelReason = (): ExecutionCancelReason => {
    if (timedOut) {
      return "timeout";
    }
    if (closed) {
      return "closed";
    }
    return "aborted";
  };

  const cancellationError = (): RakeError => {
    const reason = cancelReason();
    const code =
      reason === "timeout"
        ? "RAKE_TIMEOUT"
        : reason === "closed"
          ? "RAKE_RUNTIME_CLOSED"
          : "RAKE_ABORTED";
    const message =
      reason === "timeout"
        ? `Execution "${request.operation}" timed out`
        : reason === "closed"
          ? `Execution "${request.operation}" stopped because the provider closed`
          : `Execution "${request.operation}" was aborted`;
    return new RakeError(code, message, {
      context: { executionId: input.executionId, operation: request.operation, reason },
    });
  };

  return {
    executionId: input.executionId,
    operation: request.operation,
    startedAt: Date.now(),
    deadline,
    signal,
    logger: input.logger,
    get timedOut() {
      return timedOut;
    },
    get closed() {
      return closed;
    },
    cancelReason,
    cancellationError,
    dispose() {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
    },
    markClosed() {
      closed = true;
      controller.abort();
    },
  };
}

/** Throws the handle's cancellation error when the combined signal aborted. */
export function throwIfCancelled(handle: ExecutionHandle): void {
  if (handle.signal.aborted) {
    throw handle.cancellationError();
  }
}

/** Normalizes handler and provider failures into a stable RakeError. */
export function normalizeExecutionError(
  error: unknown,
  operation: string,
  executionId: string,
): RakeError {
  if (isRakeError(error)) {
    return error;
  }
  return new RakeError("RAKE_EXECUTION_FAILED", `Execution "${operation}" failed`, {
    cause: error,
    context: { executionId, operation },
  });
}

/** Serializes an error for crossing the worker boundary. */
export function serializeExecutionError(error: RakeError): SerializedRakeError {
  return error.toJSON();
}

/** Rebuilds a RakeError received from a worker. */
export function deserializeExecutionError(error: SerializedRakeError): RakeError {
  return new RakeError(error.code, error.message, { context: error.context });
}

/**
 * Races a promise against cancellation so a unary handler that ignores its
 * signal cannot block the caller forever.
 */
export function abortable<T>(promise: Promise<T>, handle: ExecutionHandle): Promise<T> {
  if (handle.signal.aborted) {
    return Promise.reject(handle.cancellationError());
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(handle.cancellationError());
    };
    handle.signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        handle.signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        handle.signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

/**
 * Consumes an event stream, collecting streamed items under a bound. Used by
 * `execute` implementations; it never buffers more than `maxItems`.
 */
export async function collectExecution(
  events: AsyncIterable<ExecutionEvent>,
  mode: ExecutionMode,
  maxItems: number,
): Promise<ExecutionResult> {
  const items: unknown[] = [];
  let executionId: string | undefined;
  let operation: string | undefined;
  let value: unknown;
  let itemCount = 0;
  let durationMs = 0;

  for await (const event of events) {
    executionId ??= event.executionId;
    if (event.type === "started") {
      operation = event.operation;
      continue;
    }
    if (event.type === "item") {
      itemCount += 1;
      if (itemCount > maxItems) {
        throw new RakeError(
          "RAKE_LIMIT_EXCEEDED",
          `Execution produced more than ${String(maxItems)} items for execute`,
          { context: { executionId: event.executionId, limit: maxItems } },
        );
      }
      items.push(event.value);
      continue;
    }
    if (event.type === "completed") {
      value = event.value;
      itemCount = event.itemCount;
      durationMs = event.durationMs;
    }
  }

  if (executionId === undefined || operation === undefined) {
    throw new RakeError("RAKE_EXECUTION_FAILED", "Execution ended without a started event", {
      context: { mode },
    });
  }

  return {
    executionId,
    operation,
    mode,
    status: "completed",
    value,
    items,
    itemCount,
    durationMs,
  };
}
