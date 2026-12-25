import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import type { Readable } from "node:stream";
import { type Logger, RakeError, silentLogger } from "@rake/connector-sdk";
import {
  encodeWorkerInput,
  isExecutionProtocolCompatible,
  parseWorkerOutput,
  type WorkerInput,
} from "./protocol.js";
import {
  collectExecution,
  createExecutionHandle,
  type ExecutionHandle,
  positiveInteger,
  throwIfCancelled,
  deserializeExecutionError,
  DEFAULT_MAX_RESULT_ITEMS,
  validateRequest,
} from "./run.js";
import {
  EXECUTION_PROTOCOL_VERSION,
  type ExecutionCancelReason,
  type ExecutionEvent,
  type ExecutionOptions,
  type ExecutionProvider,
  type ExecutionRequest,
  type ExecutionResult,
} from "./types.js";

const MEBIBYTE = 1024 * 1024;

/** Options for the child-process provider. */
export interface IsolatedExecutionProviderOptions {
  /**
   * Absolute path to an operator-provided worker module. It is loaded by the
   * worker's own code; the host never evaluates module source or accepts a path
   * from execution input.
   */
  readonly workerPath: string;
  readonly workerArgs?: readonly string[];
  readonly cwd?: string;
  /** Extra environment variables merged over the parent environment. */
  readonly env?: Readonly<Record<string, string>>;
  readonly startupTimeoutMs?: number;
  readonly defaultTimeoutMs?: number;
  /** Grace period for a worker to acknowledge cancellation before SIGKILL. */
  readonly cancelGraceMs?: number;
  readonly shutdownTimeoutMs?: number;
  readonly maxMessageBytes?: number;
  readonly maxResultItems?: number;
  readonly logger?: Logger;
}

function protocolError(message: string, context: Readonly<Record<string, unknown>>): RakeError {
  return new RakeError("RAKE_PROTOCOL_INVALID", message, { context });
}

function waitWithTimeout(promise: Promise<unknown>, timeoutMs: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        resolve(false);
      }
    }, timeoutMs);
    promise.then(
      () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(true);
        }
      },
      () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(true);
        }
      },
    );
  });
}

/**
 * Reads newline-delimited messages with a hard byte bound. The async iterator
 * applies backpressure: it does not pull the next chunk until the consumer asks.
 */
async function* readLines(stream: Readable, maxBytes: number): AsyncGenerator<string> {
  let buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  try {
    for await (const chunk of stream) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
      buffer = buffer.length === 0 ? bytes : Buffer.concat([buffer, bytes]);
      let newline = buffer.indexOf(0x0a);
      while (newline !== -1) {
        const raw = buffer.subarray(0, newline);
        buffer = buffer.subarray(newline + 1);
        if (raw.byteLength > maxBytes) {
          throw protocolError("Worker message exceeded maxMessageBytes", {
            limit: maxBytes,
            bytes: raw.byteLength,
          });
        }
        const line = raw.toString("utf8").replace(/\r$/, "");
        if (line.length > 0) {
          yield line;
        }
        newline = buffer.indexOf(0x0a);
      }
      if (buffer.byteLength > maxBytes) {
        throw protocolError("Worker message exceeded maxMessageBytes", {
          limit: maxBytes,
          bytes: buffer.byteLength,
        });
      }
    }
  } catch (error) {
    // A stream error means the worker output ended. Callers distinguish a
    // startup failure from a mid-run crash using spawnError and the exit code.
    if (error instanceof RakeError) {
      throw error;
    }
    return;
  }
  if (buffer.byteLength > 0) {
    if (buffer.byteLength > maxBytes) {
      throw protocolError("Worker message exceeded maxMessageBytes", {
        limit: maxBytes,
        bytes: buffer.byteLength,
      });
    }
    const line = buffer.toString("utf8").replace(/\r$/, "");
    if (line.length > 0) {
      yield line;
    }
  }
}

function writeMessage(child: ChildProcess, message: WorkerInput): Promise<void> {
  const stdin = child.stdin;
  if (stdin === null || stdin.destroyed || !stdin.writable) {
    return Promise.reject(
      new RakeError("RAKE_EXECUTION_FAILED", "Isolated worker stdin is not writable"),
    );
  }
  return new Promise<void>((resolve, reject) => {
    stdin.write(encodeWorkerInput(message), (error) => {
      if (error === null || error === undefined) {
        resolve();
      } else {
        reject(
          new RakeError("RAKE_EXECUTION_FAILED", "Failed to write to isolated worker", {
            cause: error,
          }),
        );
      }
    });
  });
}

interface ExitInfo {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
}

class IsolatedExecutionProvider implements ExecutionProvider {
  readonly mode = "isolated" as const;
  readonly protocolVersion = EXECUTION_PROTOCOL_VERSION;
  readonly #workerPath: string;
  readonly #workerArgs: readonly string[];
  readonly #cwd: string | undefined;
  readonly #env: Readonly<Record<string, string>>;
  readonly #startupTimeoutMs: number;
  readonly #defaultTimeoutMs: number | undefined;
  readonly #cancelGraceMs: number;
  readonly #shutdownTimeoutMs: number;
  readonly #maxMessageBytes: number;
  readonly #maxResultItems: number;
  readonly #logger: Logger;
  readonly #children = new Set<ChildProcess>();
  readonly #exits = new Map<ChildProcess, Promise<void>>();
  readonly #handles = new Set<ExecutionHandle>();
  #closed = false;

  constructor(options: IsolatedExecutionProviderOptions) {
    if (options.workerPath.length === 0 || !path.isAbsolute(options.workerPath)) {
      throw new RakeError("RAKE_CONFIG_INVALID", "Isolated workerPath must be an absolute path", {
        context: { workerPath: options.workerPath },
      });
    }
    if (options.cwd !== undefined && !path.isAbsolute(options.cwd)) {
      throw new RakeError("RAKE_CONFIG_INVALID", "Isolated worker cwd must be an absolute path", {
        context: { cwd: options.cwd },
      });
    }
    for (const arg of options.workerArgs ?? []) {
      if (typeof arg !== "string") {
        throw new RakeError("RAKE_CONFIG_INVALID", "Isolated worker args must be strings");
      }
    }
    this.#workerPath = options.workerPath;
    this.#workerArgs = options.workerArgs ?? [];
    this.#cwd = options.cwd;
    this.#env = options.env ?? {};
    this.#startupTimeoutMs = positiveInteger(
      options.startupTimeoutMs ?? 5_000,
      "startupTimeoutMs",
      120_000,
    );
    this.#defaultTimeoutMs =
      options.defaultTimeoutMs === undefined
        ? undefined
        : positiveInteger(options.defaultTimeoutMs, "defaultTimeoutMs", 24 * 60 * 60 * 1000);
    this.#cancelGraceMs = positiveInteger(options.cancelGraceMs ?? 500, "cancelGraceMs", 60_000);
    this.#shutdownTimeoutMs = positiveInteger(
      options.shutdownTimeoutMs ?? 500,
      "shutdownTimeoutMs",
      60_000,
    );
    this.#maxMessageBytes = positiveInteger(
      options.maxMessageBytes ?? MEBIBYTE,
      "maxMessageBytes",
      16 * MEBIBYTE,
    );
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
    for (const handle of this.#handles) {
      handle.markClosed();
    }
    const children = [...this.#children];
    for (const child of children) {
      child.kill("SIGKILL");
    }
    await Promise.allSettled(children.map((child) => this.#exits.get(child) ?? Promise.resolve()));
  }

  #assertOpen(): void {
    if (this.#closed) {
      throw new RakeError("RAKE_RUNTIME_CLOSED", "Execution provider is closed");
    }
  }

  #spawn(): { child: ChildProcess; exit: Promise<void>; exitInfo: () => ExitInfo } {
    const child = spawn(this.#workerPath, [...this.#workerArgs], {
      cwd: this.#cwd,
      env: { ...process.env, ...this.#env },
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
      windowsHide: true,
    });
    this.#children.add(child);
    // Writing to a worker that already exited raises EPIPE asynchronously; the
    // run loop reports the exit itself, so the pipe error is not actionable.
    child.stdin?.on("error", () => undefined);

    let exitInfo: ExitInfo = { code: null, signal: null };
    const exit = new Promise<void>((resolve) => {
      child.once("exit", (code, signal) => {
        exitInfo = { code, signal };
        resolve();
      });
      child.once("error", () => {
        resolve();
      });
    });
    exit.then(() => {
      this.#children.delete(child);
      this.#exits.delete(child);
    });
    this.#exits.set(child, exit);
    return { child, exit, exitInfo: () => exitInfo };
  }

  async *#events(
    request: ExecutionRequest,
    options: ExecutionOptions,
  ): AsyncGenerator<ExecutionEvent, void, undefined> {
    this.#assertOpen();
    validateRequest(request);
    const executionId = request.executionId ?? randomUUID();
    const logger = options.logger ?? this.#logger;
    const handle = createExecutionHandle({
      request,
      options,
      executionId,
      defaultTimeoutMs: this.#defaultTimeoutMs,
      logger,
      upstreamSignal: new AbortController().signal,
    });
    this.#handles.add(handle);

    const { child, exit, exitInfo } = this.#spawn();
    let stderrBytes = 0;
    let spawnError: Error | undefined;
    child.stderr?.on("data", (chunk: Buffer) => {
      stderrBytes += chunk.byteLength;
    });
    child.on("error", (error) => {
      spawnError = error;
    });

    let startupTimedOut = false;
    const startupTimer = setTimeout(() => {
      startupTimedOut = true;
      child.kill("SIGKILL");
    }, this.#startupTimeoutMs);
    startupTimer.unref();

    const stdout = child.stdout;
    if (stdout === null) {
      clearTimeout(startupTimer);
      child.kill("SIGKILL");
      throw new RakeError("RAKE_EXECUTION_FAILED", "Isolated worker has no stdout", {
        context: { executionId, operation: request.operation },
      });
    }

    const lines = readLines(stdout, this.#maxMessageBytes)[Symbol.asyncIterator]();
    let sawTerminal = false;
    let itemCount = 0;
    let graceTimer: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;

    try {
      const first = await lines.next();
      clearTimeout(startupTimer);
      if (first.done === true) {
        if (startupTimedOut) {
          throw new RakeError("RAKE_TIMEOUT", "Isolated worker did not start in time", {
            context: {
              executionId,
              operation: request.operation,
              timeoutMs: this.#startupTimeoutMs,
            },
          });
        }
        await waitWithTimeout(exit, this.#shutdownTimeoutMs);
        const info = exitInfo();
        throw new RakeError("RAKE_EXECUTION_FAILED", "Isolated worker failed to start", {
          cause: spawnError,
          context: {
            executionId,
            operation: request.operation,
            exitCode: info.code,
            signal: info.signal,
          },
        });
      }

      const ready = parseWorkerOutput(first.value);
      if (ready.type !== "ready") {
        throw protocolError("Isolated worker did not send a ready message", {
          executionId,
          messageType: ready.type,
        });
      }
      if (!isExecutionProtocolCompatible(ready.protocolVersion)) {
        throw new RakeError(
          "RAKE_API_VERSION_MISMATCH",
          "Isolated worker protocol version is incompatible",
          {
            context: {
              executionId,
              workerVersion: ready.protocolVersion,
              hostVersion: EXECUTION_PROTOCOL_VERSION,
            },
          },
        );
      }

      yield {
        type: "started",
        executionId,
        operation: request.operation,
        mode: this.mode,
        protocolVersion: this.protocolVersion,
        startedAt: handle.startedAt,
      };

      throwIfCancelled(handle);
      await writeMessage(child, {
        type: "run",
        protocolVersion: this.protocolVersion,
        executionId,
        operation: request.operation,
        input: request.input,
        deadline: handle.deadline,
        limits: options.limits,
      });

      onAbort = () => {
        void writeMessage(child, { type: "cancel", executionId }).catch(() => undefined);
        graceTimer = setTimeout(() => {
          child.kill("SIGKILL");
        }, this.#cancelGraceMs);
        graceTimer.unref();
      };
      if (handle.signal.aborted) {
        onAbort();
      } else {
        handle.signal.addEventListener("abort", onAbort, { once: true });
      }

      while (true) {
        const next = await lines.next();
        if (next.done === true) {
          break;
        }
        const message = parseWorkerOutput(next.value);
        if (message.type === "ready") {
          throw protocolError("Isolated worker sent a duplicate ready message", {
            executionId,
          });
        }
        if (message.executionId !== executionId) {
          throw protocolError("Isolated worker message used an unexpected execution id", {
            executionId,
            received: message.executionId,
          });
        }
        switch (message.type) {
          case "started":
            break;
          case "progress":
            yield {
              type: "progress",
              executionId,
              completed: message.completed,
              total: message.total,
            };
            break;
          case "item":
            itemCount += 1;
            yield { type: "item", executionId, value: message.value };
            break;
          case "pong":
            break;
          case "completed":
            sawTerminal = true;
            yield {
              type: "completed",
              executionId,
              value: message.value,
              itemCount,
              durationMs: Date.now() - handle.startedAt,
            };
            return;
          case "failed": {
            sawTerminal = true;
            const failure = deserializeExecutionError(message.error);
            yield {
              type: "failed",
              executionId,
              error: failure.toJSON(),
              durationMs: Date.now() - handle.startedAt,
            };
            throw failure;
          }
          case "cancelled":
            sawTerminal = true;
            yield {
              type: "cancelled",
              executionId,
              reason: handle.cancelReason(),
              durationMs: Date.now() - handle.startedAt,
            };
            throw handle.cancellationError();
        }
      }

      if (!sawTerminal) {
        if (handle.signal.aborted) {
          const reason: ExecutionCancelReason = handle.cancelReason();
          yield {
            type: "cancelled",
            executionId,
            reason,
            durationMs: Date.now() - handle.startedAt,
          };
          throw handle.cancellationError();
        }
        if (startupTimedOut) {
          throw new RakeError("RAKE_TIMEOUT", "Isolated worker did not start in time", {
            context: { executionId, operation: request.operation },
          });
        }
        await waitWithTimeout(exit, this.#shutdownTimeoutMs);
        const info = exitInfo();
        if (spawnError !== undefined) {
          throw new RakeError("RAKE_EXECUTION_FAILED", "Failed to start isolated worker", {
            cause: spawnError,
            context: { executionId, operation: request.operation },
          });
        }
        throw new RakeError("RAKE_EXECUTION_FAILED", "Isolated worker exited before completing", {
          context: {
            executionId,
            operation: request.operation,
            exitCode: info.code,
            signal: info.signal,
            stderrBytes,
          },
        });
      }
    } finally {
      clearTimeout(startupTimer);
      if (graceTimer !== undefined) {
        clearTimeout(graceTimer);
      }
      if (onAbort !== undefined) {
        handle.signal.removeEventListener("abort", onAbort);
      }
      handle.dispose();
      this.#handles.delete(handle);
      await this.#terminate(child, exit);
    }
  }

  async #terminate(child: ChildProcess, exit: Promise<void>): Promise<void> {
    if (child.exitCode !== null || child.signalCode !== null) {
      return;
    }
    this.#logger.debug("Stopping isolated worker", { pid: child.pid ?? null });
    if (child.stdin !== null && !child.stdin.destroyed) {
      try {
        child.stdin.write(encodeWorkerInput({ type: "shutdown" }));
      } catch {
        // Fall through to kill.
      }
    }
    if (await waitWithTimeout(exit, this.#shutdownTimeoutMs)) {
      return;
    }
    child.kill("SIGKILL");
    await waitWithTimeout(exit, this.#shutdownTimeoutMs);
  }
}

/**
 * Creates a child-process execution provider.
 *
 * The child receives a strict NDJSON protocol. It provides process and failure
 * separation, **not** a hardened security sandbox: the worker inherits the
 * environment, filesystem, and network access of its process.
 */
export function createIsolatedExecutionProvider(
  options: IsolatedExecutionProviderOptions,
): ExecutionProvider {
  return new IsolatedExecutionProvider(options);
}
