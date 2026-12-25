/**
 * Machine-safe output helpers.
 *
 * Values are converted to JSON explicitly so bytes, bigints, dates, and cycles
 * have deterministic representations. Error payloads never include raw values,
 * secrets, or stack traces.
 */

import { isRakeError } from "@rake/connector-sdk";
import { UsageError } from "./args.js";

/** Recursively converts a value into something `JSON.stringify` accepts. */
export function toJsonSafe(value: unknown, seen: Set<object> = new Set()): unknown {
  if (value === null) {
    return null;
  }
  switch (typeof value) {
    case "string":
    case "boolean":
      return value;
    case "number":
      return Number.isFinite(value) ? value : null;
    case "bigint":
      return value.toString();
    case "undefined":
    case "function":
    case "symbol":
      return null;
    case "object":
      break;
  }

  const object = value as object;
  if (seen.has(object)) {
    return "[Circular]";
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (value instanceof Uint8Array) {
    return { type: "bytes", base64: Buffer.from(value).toString("base64") };
  }

  seen.add(object);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => toJsonSafe(item, seen));
    }
    const result: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      result[key] = toJsonSafe(entry, seen);
    }
    return result;
  } finally {
    seen.delete(object);
  }
}

/** Serializes one value as a single JSON line (without a trailing newline). */
export function toJsonLine(value: unknown): string {
  return JSON.stringify(toJsonSafe(value));
}

/** Serializes a value with optional indentation. */
export function toJsonText(value: unknown, pretty = false): string {
  return pretty ? JSON.stringify(toJsonSafe(value), null, 2) : JSON.stringify(toJsonSafe(value));
}

export interface ErrorPayload {
  readonly code: string;
  readonly message: string;
  readonly context?: Readonly<Record<string, unknown>>;
}

export interface CliFailure {
  readonly payload: ErrorPayload;
  readonly exitCode: number;
}

/** Maps any error to a stable CLI payload and exit code. */
export function describeFailure(error: unknown): CliFailure {
  if (error instanceof UsageError) {
    return {
      payload: { code: "CLI_USAGE_ERROR", message: error.message },
      exitCode: 2,
    };
  }
  if (isRakeError(error)) {
    return {
      payload: {
        code: error.code,
        message: error.message,
        context: error.context,
      },
      exitCode: 1,
    };
  }
  return {
    payload: { code: "CLI_INTERNAL_ERROR", message: "Unexpected CLI failure" },
    exitCode: 1,
  };
}
