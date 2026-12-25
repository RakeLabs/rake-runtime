/**
 * Execution context passed to connectors.
 *
 * Contexts carry cancellation, logging, secret access and resource limits so
 * connectors never reach for globals.
 */

import type { Logger } from "./logger.js";

/** Resolves a secret reference to its value. Implementations must not log values. */
export interface SecretAccessor {
  get(reference: string): string | Promise<string>;
}

/** Bounds applied to a connector operation. Connectors must enforce these. */
export interface ResourceLimits {
  readonly maxBytes?: number;
  readonly maxRecords?: number;
  readonly maxConcurrency?: number;
}

/** Context available to a connector for its whole lifetime. */
export interface ConnectorContext {
  /** Name of the configured source this connector instance serves. */
  readonly sourceName: string;
  /** Aborts when the runtime closes or the caller cancels. */
  readonly signal: AbortSignal;
  /** Redaction-aware logger. */
  readonly logger: Logger;
  /** Secret resolver. Values returned here must never be logged. */
  readonly secrets: SecretAccessor;
  /** Resource bounds the connector must respect. */
  readonly limits: ResourceLimits;
  /** Correlation id for tracing one logical call chain. */
  readonly correlationId: string;
  /** Default timeout for operations, when configured. */
  readonly timeoutMs: number | undefined;
}

/** Context for a single operation invocation. */
export interface OperationContext extends ConnectorContext {
  /** Operation name, e.g. `list`, `read`, `query`. */
  readonly operation: string;
  /** Absolute deadline as epoch milliseconds, or undefined when unbounded. */
  readonly deadline: number | undefined;
}

export type HealthStatusState = "healthy" | "degraded" | "unhealthy";

export interface HealthStatus {
  readonly status: HealthStatusState;
  readonly message?: string;
  readonly details?: Readonly<Record<string, unknown>>;
}
