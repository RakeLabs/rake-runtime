/**
 * Typed error taxonomy.
 *
 * Every framework error carries a stable, machine-readable code and a redacted
 * context object. Callers can branch on `error.code` without parsing messages.
 */

import { redact } from "./redact.js";

export const RAKE_ERROR_CODES = [
  "RAKE_CONFIG_INVALID",
  "RAKE_MANIFEST_INVALID",
  "RAKE_API_VERSION_MISMATCH",
  "RAKE_CONNECTOR_NOT_FOUND",
  "RAKE_SOURCE_NOT_FOUND",
  "RAKE_SOURCE_ALREADY_EXISTS",
  "RAKE_OPERATION_UNSUPPORTED",
  "RAKE_CAPABILITY_UNSUPPORTED",
  "RAKE_CONNECTION_FAILED",
  "RAKE_OPERATION_FAILED",
  "RAKE_INVALID_INPUT",
  "RAKE_TIMEOUT",
  "RAKE_ABORTED",
  "RAKE_RUNTIME_CLOSED",
  "RAKE_PATH_ESCAPE",
  "RAKE_SYMLINK_REJECTED",
  "RAKE_LIMIT_EXCEEDED",
  "RAKE_QUERY_INVALID",
  "RAKE_QUERY_FAILED",
  "RAKE_STAGING_FAILED",
  "RAKE_VALIDATION_FAILED",
  "RAKE_EXECUTION_FAILED",
  "RAKE_PROTOCOL_INVALID",
] as const;

export type RakeErrorCode = (typeof RAKE_ERROR_CODES)[number];

export interface RakeErrorOptions {
  readonly cause?: unknown;
  readonly context?: Readonly<Record<string, unknown>>;
}

export interface SerializedRakeError {
  readonly name: string;
  readonly code: RakeErrorCode;
  readonly message: string;
  readonly context: Readonly<Record<string, unknown>>;
}

/** The single error type thrown by Rake core, the SDK, and official connectors. */
export class RakeError extends Error {
  readonly code: RakeErrorCode;
  readonly context: Readonly<Record<string, unknown>>;

  constructor(code: RakeErrorCode, message: string, options: RakeErrorOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "RakeError";
    this.code = code;
    this.context = Object.freeze(redact(options.context ?? {}) as Record<string, unknown>);
  }

  toJSON(): SerializedRakeError {
    return {
      name: this.name,
      code: this.code,
      message: this.message,
      context: this.context,
    };
  }
}

/** Narrows an unknown value to a RakeError. */
export function isRakeError(value: unknown): value is RakeError {
  return value instanceof RakeError;
}

/**
 * Normalizes any thrown value into a RakeError. Existing RakeErrors pass
 * through untouched; everything else is wrapped with the fallback code.
 */
export function toRakeError(
  error: unknown,
  fallbackCode: RakeErrorCode,
  fallbackMessage: string,
  context: Readonly<Record<string, unknown>> = {},
): RakeError {
  if (isRakeError(error)) {
    return error;
  }
  return new RakeError(fallbackCode, fallbackMessage, { cause: error, context });
}

/** Throws when `value` is not a RakeError, used for narrowing in tests. */
export function assertRakeError(value: unknown): asserts value is RakeError {
  if (!isRakeError(value)) {
    throw new Error(`Expected a RakeError, received: ${String(value)}`);
  }
}
