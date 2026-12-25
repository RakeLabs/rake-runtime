import { randomUUID } from "node:crypto";
import { RakeError, type Logger, silentLogger, type ResourceLimits } from "@rake/connector-sdk";
import {
  abortable,
  collectExecution,
  createExecutionHandle,
  DEFAULT_MAX_RESULT_ITEMS,
  type ExecutionHandle,
  normalizeExecutionError,
  positiveInteger,
  throwIfCancelled,
  validateRequest,
} from "./run.js";
import {
  EXECUTION_PROTOCOL_VERSION,
  type ExecutionEvent,
  type ExecutionHandlerDefinition,
  type ExecutionOptions,
  type ExecutionProvider,
  type ExecutionRequest,
  type ExecutionResult,
} from "./types.js";

const MAX_OPERATION_LENGTH = 256;
const MAX_BUFFERED_PROGRESS = 64;
const MAX_TIMEOUT_MS = 24 * 60 * 60 * 1000;

/** Options for the in-process provider. */
export interface EmbeddedExecutionProviderOptions {
  /** Named handlers. Nothing is loaded dynamically. */
  readonly handlers: Readonly<Record<string, ExecutionHandlerDefinition>>;
  readonly defaultTimeoutMs?: number;
  /** Bound applied by `execute` when it collects streamed items. */
  readonly maxResultItems?: number;
  readonly logger?: Logger;
}

function isAsyncIterable(value: unknown): value is AsyncIterable<unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { [Symbol.asyncIterator]?: unknown })[Symbol.asyncIterator] === "function"
  );
}

function validateHandlers(handlers: Readonly<Record<string, ExecutionHandlerDefinition>>): void {
  for (const [operation, definition] of Object.entries(handlers)) {
    if (
      operation.length === 0 ||
      operation.length > MAX_OPERATION_LENGTH ||
      !/^[a-z][a-z0-9._-]*$/i.test(operation)
    ) {
      throw new RakeError("RAKE_CONFIG_INVALID", "Invalid embedded execution operation name", {
        context: { operation: operation.slice(0, 64) },
      });
    }
    if (typeof definition?.handler !== "function") {
      throw new RakeError("RAKE_CONFIG_INVALID", "Execution handler must be a function", {
        context: { operation },
      });
    }
    if (typeof definition.streaming !== "boolean") {
      throw new RakeError("RAKE_CONFIG_INVALID", "Execution handler must declare streaming", {
        context: { operation },
      });
    }
  }
}

class EmbeddedExecutionProvider implements ExecutionProvider {
  readonly mode = "embedded" as const;
  readonly protocolVersion = EXECUTION_PROTOCOL_VERSION;
  readonly #handlers: Readonly<Record<string, ExecutionHandlerDefinition>>;
  readonly #defaultTimeoutMs: number | undefined;
  readonly #maxResultItems: number;
  readonly #logger: Logger;
  readonly #active = new Set<ExecutionHandle>();
  #closed = false;

  constructor(options: EmbeddedExecutionProviderOptions) {
    validateHandlers(options.handlers);
    this.#handlers = options.handlers;
    this.#defaultTimeoutMs =
      options.defaultTimeoutMs === undefined
        ? undefined
        : positiveInteger(options.defaultTimeoutMs, "defaultTimeoutMs", MAX_TIMEOUT_MS);
    this.#maxResultItems =
      options.maxResultItems === undefined
        ? DEFAULT_MAX_RESULT_ITEMS
        : positiveInteger(options.maxResultItems, "maxResultItems", 10_000_000);
    this.#logger = options.logger ?? silentLogger;
  }

  async execute(
    request: ExecutionRequest,
    options: ExecutionOptions = {},
  ): Promise<ExecutionResult> {
    return collectExecution(this.stream(request, options), this.mode, this.#maxResultItems);
  }

  stream(request: ExecutionRequest, options: ExecutionOptions = {}): AsyncIterable<ExecutionEvent> {
    return this.#events(request, options);
  }

  async close(): Promise<void> {
    if (this.#closed) {
      return;
    }
    this.#closed = true;
    for (const handle of this.#active) {
      handle.markClosed();
    }
  }

  #assertOpen(): void {
    if (this.#closed) {
      throw new RakeError("RAKE_RUNTIME_CLOSED", "Execution provider is closed");
    }
  }

  async *#events(
    request: ExecutionRequest,
    options: ExecutionOptions,
  ): AsyncGenerator<ExecutionEvent, void, undefined> {
    this.#assertOpen();
    validateRequest(request);
    const definition = this.#handlers[request.operation];
    if (definition === undefined) {
      throw new RakeError(
        "RAKE_OPERATION_UNSUPPORTED",
        `No embedded execution handler for operation "${request.operation}"`,
        { context: { operation: request.operation } },
      );
    }

    const executionId = request.executionId ?? randomUUID();
    const logger = options.logger ?? this.#logger;
    const limits: ResourceLimits = options.limits ?? {};
    const handle = createExecutionHandle({
      request,
      options,
      executionId,
      defaultTimeoutMs: this.#defaultTimeoutMs,
      logger,
      upstreamSignal: this.#closeSignal,
    });
    this.#active.add(handle);

    const progress: ExecutionEvent[] = [];
    const context = {
      executionId,
      operation: request.operation,
      signal: handle.signal,
      deadline: handle.deadline,
      logger,
      limits,
      progress: (completed: number, total?: number): void => {
        if (progress.length >= MAX_BUFFERED_PROGRESS) {
          return;
        }
        progress.push({
          type: "progress",
          executionId,
          completed,
          total,
        });
      },
    };

    let itemCount = 0;
    try {
      yield {
        type: "started",
        executionId,
        operation: request.operation,
        mode: this.mode,
        protocolVersion: this.protocolVersion,
        startedAt: handle.startedAt,
      };
      throwIfCancelled(handle);

      if (definition.streaming) {
        const produced = await definition.handler(request.input, context);
        if (!isAsyncIterable(produced)) {
          throw new RakeError(
            "RAKE_EXECUTION_FAILED",
            "Streaming execution handler did not return an async iterable",
            { context: { executionId, operation: request.operation } },
          );
        }
        for await (const value of produced) {
          throwIfCancelled(handle);
          while (progress.length > 0) {
            yield progress.shift() as ExecutionEvent;
          }
          itemCount += 1;
          yield { type: "item", executionId, value };
        }
      } else {
        const value = await abortable(
          Promise.resolve(definition.handler(request.input, context)),
          handle,
        );
        while (progress.length > 0) {
          yield progress.shift() as ExecutionEvent;
        }
        throwIfCancelled(handle);
        yield {
          type: "completed",
          executionId,
          value,
          itemCount: 0,
          durationMs: Date.now() - handle.startedAt,
        };
        return;
      }

      while (progress.length > 0) {
        yield progress.shift() as ExecutionEvent;
      }
      throwIfCancelled(handle);
      yield {
        type: "completed",
        executionId,
        value: undefined,
        itemCount,
        durationMs: Date.now() - handle.startedAt,
      };
    } catch (error) {
      const durationMs = Date.now() - handle.startedAt;
      if (handle.signal.aborted) {
        const cancelled = handle.cancellationError();
        yield {
          type: "cancelled",
          executionId,
          reason: handle.cancelReason(),
          durationMs,
        };
        throw cancelled;
      }
      const normalized = normalizeExecutionError(error, request.operation, executionId);
      yield {
        type: "failed",
        executionId,
        error: normalized.toJSON(),
        durationMs,
      };
      throw normalized;
    } finally {
      handle.dispose();
      this.#active.delete(handle);
    }
  }

  /** Placeholder signal kept stable until `close` marks handles closed. */
  readonly #closeSignal = new AbortController().signal;
}

/**
 * Creates an in-process execution provider.
 *
 * Handlers are registered explicitly. There is no `eval`, dynamic import, or
 * code-from-input path in this provider.
 */
export function createEmbeddedExecutionProvider(
  options: EmbeddedExecutionProviderOptions,
): ExecutionProvider {
  return new EmbeddedExecutionProvider(options);
}
