/**
 * Shared execution contracts.
 *
 * Embedded and isolated providers expose the same request/result/event shape.
 * The contract is deliberately small: an execution names a registered
 * operation, carries opaque input, and reports lifecycle events. It never
 * executes arbitrary code supplied by the caller.
 */

import type { Logger, ResourceLimits, SerializedRakeError } from "@rake/connector-sdk";

/** Version of the host/worker execution protocol. */
export const EXECUTION_PROTOCOL_VERSION = "1.0.0" as const;

/** Where an execution runs. Remote is designed but not implemented yet. */
export type ExecutionMode = "embedded" | "isolated" | "remote";

/** Why an execution stopped without completing. */
export type ExecutionCancelReason = "aborted" | "timeout" | "closed";

/** A request to run one named operation. */
export interface ExecutionRequest {
  /** Operation name registered by the provider. */
  readonly operation: string;
  /** Opaque input passed to the handler; the handler validates it. */
  readonly input?: unknown;
  /** Caller-supplied id; generated when omitted. */
  readonly executionId?: string;
  /** Absolute deadline as epoch milliseconds. */
  readonly deadline?: number;
}

/** Per-run cancellation, deadline, logging, and resource bounds. */
export interface ExecutionOptions {
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly limits?: ResourceLimits;
  readonly logger?: Logger;
}

/** Lifecycle events emitted by every provider. */
export type ExecutionEvent =
  | {
      readonly type: "started";
      readonly executionId: string;
      readonly operation: string;
      readonly mode: ExecutionMode;
      readonly protocolVersion: string;
      readonly startedAt: number;
    }
  | {
      readonly type: "progress";
      readonly executionId: string;
      readonly completed: number;
      readonly total: number | undefined;
    }
  | { readonly type: "item"; readonly executionId: string; readonly value: unknown }
  | {
      readonly type: "completed";
      readonly executionId: string;
      /** Unary result. Undefined for streaming handlers. */
      readonly value: unknown;
      readonly itemCount: number;
      readonly durationMs: number;
    }
  | {
      readonly type: "failed";
      readonly executionId: string;
      readonly error: SerializedRakeError;
      readonly durationMs: number;
    }
  | {
      readonly type: "cancelled";
      readonly executionId: string;
      readonly reason: ExecutionCancelReason;
      readonly durationMs: number;
    };

/** Result of `execute`, which collects streamed items under a bound. */
export interface ExecutionResult {
  readonly executionId: string;
  readonly operation: string;
  readonly mode: ExecutionMode;
  readonly status: "completed";
  readonly value: unknown;
  readonly items: readonly unknown[];
  readonly itemCount: number;
  readonly durationMs: number;
}

/** Common provider contract. */
export interface ExecutionProvider {
  readonly mode: ExecutionMode;
  readonly protocolVersion: string;
  /** Runs a handler and collects any streamed items under a bound. */
  execute(request: ExecutionRequest, options?: ExecutionOptions): Promise<ExecutionResult>;
  /** Streams lifecycle events. Terminal failures are thrown after the event. */
  stream(request: ExecutionRequest, options?: ExecutionOptions): AsyncIterable<ExecutionEvent>;
  /** Aborts active runs, stops children, and rejects new work. Idempotent. */
  close(): Promise<void>;
}

/** Context passed to a registered handler. */
export interface ExecutionHandlerContext {
  readonly executionId: string;
  readonly operation: string;
  readonly signal: AbortSignal;
  readonly deadline: number | undefined;
  readonly logger: Logger;
  readonly limits: ResourceLimits;
  /**
   * Reports progress. Progress is best-effort: a slow consumer can cause old
   * progress events to be dropped rather than buffered without bound.
   */
  progress(completed: number, total?: number): void;
}

/** A handler is a function or an async iterable producer. */
export type ExecutionHandler = (
  input: unknown,
  context: ExecutionHandlerContext,
) => unknown | AsyncIterable<unknown>;

/** Registration entry for one operation. */
export interface ExecutionHandlerDefinition {
  readonly streaming: boolean;
  readonly handler: ExecutionHandler;
}
