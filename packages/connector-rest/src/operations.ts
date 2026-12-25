import { RakeError } from "@rake/connector-sdk";
import { z } from "zod";

/** HTTP methods a REST source may expose. */
export const restMethods = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"] as const;

export type RestMethod = (typeof restMethods)[number];

export const restMethodSchema = z.enum(restMethods);

const MAX_PATH_LENGTH = 2048;
const MAX_URL_LENGTH = 8192;
const MAX_QUERY_ENTRIES = 100;
const MAX_QUERY_VALUES = 100;

const pathSchema = z
  .string()
  .min(1)
  .max(MAX_PATH_LENGTH)
  .refine((value) => !value.includes("\\"), "path must not contain backslashes")
  .refine((value) => !value.startsWith("//"), "path must not be protocol-relative")
  .refine(
    (value) => !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(value),
    "path must be relative to the configured baseUrl",
  )
  .refine(
    (value) => !value.includes("?") && !value.includes("#"),
    "path must not contain a query string or fragment; use the query field",
  )
  .describe("Path relative to the configured baseUrl. Absolute URLs are rejected.");

const queryScalarSchema = z.union([
  z.string().max(2048),
  z.number().refine((value) => Number.isFinite(value), "query numbers must be finite"),
  z.boolean(),
]);

export type RestQueryScalar = z.output<typeof queryScalarSchema>;

const queryValueSchema = z.union([
  queryScalarSchema,
  z.array(queryScalarSchema).min(1).max(MAX_QUERY_VALUES),
]);

export type RestQueryValue = z.output<typeof queryValueSchema>;

const querySchema = z
  .record(z.string().min(1).max(256), queryValueSchema)
  .default({})
  .refine(
    (value) => Object.keys(value).length <= MAX_QUERY_ENTRIES,
    `query may contain at most ${String(MAX_QUERY_ENTRIES)} parameters`,
  );

export const requestInputSchema = z
  .object({
    path: pathSchema,
    method: restMethodSchema.default("GET"),
    query: querySchema,
    body: z
      .unknown()
      .optional()
      .describe("JSON-serializable request body. Only allowed for body-capable methods."),
  })
  .strict();

export type RequestInput = z.input<typeof requestInputSchema>;
export type RequestInputParsed = z.output<typeof requestInputSchema>;

export const paginateInputSchema = z
  .object({
    path: pathSchema,
    query: querySchema,
  })
  .strict();

export type PaginateInput = z.input<typeof paginateInputSchema>;
export type PaginateInputParsed = z.output<typeof paginateInputSchema>;

/** Result of one non-streaming REST `request` call. */
export interface RestResponse {
  readonly status: number;
  readonly statusText: string;
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly contentType: string | undefined;
  readonly format: "json" | "text";
  /** Parsed JSON value, or the decoded text body. `null` for an empty body. */
  readonly body: unknown;
  readonly bytes: number;
}

/** Parses operation input, converting schema failures into `RakeError`. */
export function parseInput<S extends z.ZodType>(
  schema: S,
  input: unknown,
  operation: string,
): z.output<S> {
  const result = schema.safeParse(input);
  if (!result.success) {
    throw new RakeError("RAKE_INVALID_INPUT", `Invalid input for REST operation "${operation}"`, {
      context: {
        operation,
        issues: result.error.issues.map((issue) => ({
          path: issue.path.join("."),
          message: issue.message,
        })),
      },
    });
  }
  return result.data;
}

export const restLimits = {
  maxPathLength: MAX_PATH_LENGTH,
  maxUrlLength: MAX_URL_LENGTH,
  maxQueryEntries: MAX_QUERY_ENTRIES,
  maxQueryValues: MAX_QUERY_VALUES,
} as const;
