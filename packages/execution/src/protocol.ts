/**
 * Host/worker execution protocol.
 *
 * Messages are newline-delimited JSON. Every message is validated with a strict
 * schema before it is trusted: unknown fields, unknown message types, an
 * unexpected execution id, oversized lines, and incompatible versions all fail
 * closed. The same envelope is intended for the future self-hosted remote
 * worker, which is **not implemented**.
 */

import { isApiVersionCompatible, RAKE_ERROR_CODES, RakeError } from "@rake/connector-sdk";
import { z } from "zod";
import { EXECUTION_PROTOCOL_VERSION } from "./types.js";

const executionIdSchema = z.string().min(1).max(256);
const operationSchema = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[a-z][a-z0-9._-]*$/i, "invalid operation name");

const resourceLimitsSchema = z
  .object({
    maxBytes: z.number().finite().nonnegative().optional(),
    maxRecords: z.number().finite().nonnegative().optional(),
    maxConcurrency: z.number().finite().positive().optional(),
  })
  .strict();

export const serializedExecutionErrorSchema = z
  .object({
    name: z.literal("RakeError"),
    code: z.enum(RAKE_ERROR_CODES),
    message: z.string().min(1).max(4000),
    context: z.record(z.string(), z.unknown()),
  })
  .strict();

/** Messages the host sends to a worker. */
export const workerInputSchema = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("run"),
      protocolVersion: z.string().min(1).max(32),
      executionId: executionIdSchema,
      operation: operationSchema,
      input: z.unknown().optional(),
      deadline: z.number().finite().optional(),
      limits: resourceLimitsSchema.optional(),
    })
    .strict(),
  z.object({ type: z.literal("cancel"), executionId: executionIdSchema }).strict(),
  z.object({ type: z.literal("ping"), executionId: executionIdSchema.optional() }).strict(),
  z.object({ type: z.literal("shutdown") }).strict(),
]);

export type WorkerInput = z.output<typeof workerInputSchema>;

/** Messages a worker sends to the host. */
export const workerOutputSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("ready"), protocolVersion: z.string().min(1).max(32) }).strict(),
  z.object({ type: z.literal("started"), executionId: executionIdSchema }).strict(),
  z
    .object({
      type: z.literal("progress"),
      executionId: executionIdSchema,
      completed: z.number().int().nonnegative(),
      total: z.number().int().nonnegative().optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("item"),
      executionId: executionIdSchema,
      value: z.unknown(),
    })
    .strict(),
  z
    .object({
      type: z.literal("completed"),
      executionId: executionIdSchema,
      value: z.unknown().optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("failed"),
      executionId: executionIdSchema,
      error: serializedExecutionErrorSchema,
    })
    .strict(),
  z.object({ type: z.literal("cancelled"), executionId: executionIdSchema }).strict(),
  z
    .object({
      type: z.literal("pong"),
      executionId: executionIdSchema.optional(),
      at: z.number().int().nonnegative(),
    })
    .strict(),
]);

export type WorkerOutput = z.output<typeof workerOutputSchema>;

/** Returns true when a worker protocol version can be driven by this host. */
export function isExecutionProtocolCompatible(
  workerVersion: string,
  hostVersion: string = EXECUTION_PROTOCOL_VERSION,
): boolean {
  return isApiVersionCompatible(workerVersion, hostVersion);
}

function protocolError(message: string, context: Readonly<Record<string, unknown>>): RakeError {
  return new RakeError("RAKE_PROTOCOL_INVALID", message, { context });
}

function describeIssues(error: z.ZodError): ReadonlyArray<Record<string, string>> {
  return error.issues.map((issue) => ({
    path: issue.path.join("."),
    message: issue.message,
  }));
}

/** Parses and strictly validates one worker output line. */
export function parseWorkerOutput(line: string): WorkerOutput {
  let value: unknown;
  try {
    value = JSON.parse(line) as unknown;
  } catch (error) {
    throw new RakeError("RAKE_PROTOCOL_INVALID", "Worker message was not valid JSON", {
      cause: error,
    });
  }
  const result = workerOutputSchema.safeParse(value);
  if (!result.success) {
    throw protocolError("Worker message failed protocol validation", {
      issues: describeIssues(result.error),
    });
  }
  return result.data;
}

/** Serializes a host message as one NDJSON line. */
export function encodeWorkerInput(message: WorkerInput): string {
  return `${JSON.stringify(message)}\n`;
}

/** Validates a host message; used by worker implementations and tests. */
export function parseWorkerInput(line: string): WorkerInput {
  let value: unknown;
  try {
    value = JSON.parse(line) as unknown;
  } catch (error) {
    throw new RakeError("RAKE_PROTOCOL_INVALID", "Host message was not valid JSON", {
      cause: error,
    });
  }
  const result = workerInputSchema.safeParse(value);
  if (!result.success) {
    throw protocolError("Host message failed protocol validation", {
      issues: describeIssues(result.error),
    });
  }
  return result.data;
}
