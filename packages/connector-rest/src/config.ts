import { type ConfigValidator, type JsonSchema, RakeError } from "@rake/connector-sdk";
import { z } from "zod";
import { restMethodSchema } from "./operations.js";

const MEBIBYTE = 1024 * 1024;

const secretReference = z
  .string()
  .min(1)
  .describe("Reference resolved through the runtime secret provider; never the secret itself.");

const forbiddenHeaderNames = new Set([
  "host",
  "content-length",
  "connection",
  "transfer-encoding",
  "expect",
  "upgrade",
  "te",
  "trailer",
]);

const authSchema = z
  .discriminatedUnion("type", [
    z.object({ type: z.literal("none") }).strict(),
    z
      .object({
        type: z.literal("bearer"),
        tokenSecret: secretReference,
      })
      .strict(),
    z
      .object({
        type: z.literal("basic"),
        username: z.string().min(1).max(256),
        passwordSecret: secretReference,
      })
      .strict(),
    z
      .object({
        type: z.literal("header"),
        name: z
          .string()
          .regex(/^[A-Za-z0-9-]+$/, "header name must contain only letters, digits, and hyphens")
          .refine(
            (name) => !forbiddenHeaderNames.has(name.toLowerCase()),
            "this header is managed by the transport and cannot be set by configuration",
          ),
        valueSecret: secretReference,
      })
      .strict(),
  ])
  .default({ type: "none" });

export const paginationModes = ["none", "link", "json"] as const;
export type PaginationMode = (typeof paginationModes)[number];

const defaultPagination = {
  mode: "none" as const,
  maxPages: 100,
  maxRecords: 10_000,
  maxTotalBytes: 64 * MEBIBYTE,
};

export const restPaginationSchema = z
  .object({
    mode: z
      .enum(paginationModes)
      .default("none")
      .describe(
        "How the next page is discovered: no pagination, RFC 5988 Link, or a JSON pointer.",
      ),
    recordsPath: z
      .string()
      .min(1)
      .max(512)
      .optional()
      .describe("Dot-separated path to the array of records inside each JSON response."),
    nextPath: z
      .string()
      .min(1)
      .max(512)
      .optional()
      .describe("Dot-separated path to the next-page URL. Required when mode is json."),
    maxPages: z.number().int().positive().max(1000).default(100),
    maxRecords: z.number().int().positive().max(1_000_000).default(10_000),
    maxTotalBytes: z
      .number()
      .int()
      .positive()
      .max(1024 * MEBIBYTE)
      .default(64 * MEBIBYTE),
  })
  .strict()
  .superRefine((value, context) => {
    if (value.mode === "json" && value.nextPath === undefined) {
      context.addIssue({
        code: "custom",
        message: "nextPath is required when pagination mode is json",
        path: ["nextPath"],
      });
    }
    if (value.mode !== "json" && value.nextPath !== undefined) {
      context.addIssue({
        code: "custom",
        message: "nextPath is only used when pagination mode is json",
        path: ["nextPath"],
      });
    }
  });

export type RestPaginationConfig = z.infer<typeof restPaginationSchema>;

/** REST connector configuration. */
export const restConfigSchema = z
  .object({
    baseUrl: z
      .string()
      .min(1)
      .max(2048)
      .describe("Absolute http(s) base URL. Requests cannot leave this origin and path prefix."),
    allowInsecureHttp: z
      .boolean()
      .default(false)
      .describe("Allow plain HTTP. Disabled by default; loopback is not exempt."),
    allowedPathPrefixes: z
      .array(z.string().min(1).max(2048))
      .max(100)
      .default([])
      .describe(
        "Optional absolute path prefixes requests may target, e.g. /api/v1/. An empty list allows the whole base path.",
      ),
    allowedMethods: z
      .array(restMethodSchema)
      .min(1)
      .max(7)
      .default(["GET", "HEAD"])
      .describe("HTTP methods the connector may issue. Mutating methods must be opted into."),
    timeoutMs: z
      .number()
      .int()
      .positive()
      .max(120_000)
      .default(15_000)
      .describe("Total request timeout, including redirects and body download."),
    maxResponseBytes: z
      .number()
      .int()
      .positive()
      .max(64 * MEBIBYTE)
      .default(5 * MEBIBYTE)
      .describe("Maximum bytes read from one response body."),
    maxRequestBodyBytes: z
      .number()
      .int()
      .positive()
      .max(8 * MEBIBYTE)
      .default(1 * MEBIBYTE)
      .describe("Maximum bytes of a serialized JSON request body."),
    redirectMode: z
      .enum(["error", "manual", "follow"])
      .default("error")
      .describe(
        "error rejects redirects, manual returns the 3xx response, follow follows same-origin redirects up to maxRedirects.",
      ),
    maxRedirects: z.number().int().nonnegative().max(10).default(3),
    failOnHttpError: z
      .boolean()
      .default(true)
      .describe("Throw RAKE_OPERATION_FAILED for non-2xx responses instead of returning them."),
    userAgent: z.string().min(1).max(200).default("rake-runtime/0.0.0"),
    auth: authSchema,
    pagination: restPaginationSchema.default(defaultPagination),
  })
  .strict()
  .superRefine((value, context) => {
    let url: URL;
    try {
      url = new URL(value.baseUrl);
    } catch {
      context.addIssue({
        code: "custom",
        message: "baseUrl must be an absolute URL",
        path: ["baseUrl"],
      });
      return;
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      context.addIssue({
        code: "custom",
        message: "baseUrl must use http or https",
        path: ["baseUrl"],
      });
    }
    if (url.username !== "" || url.password !== "") {
      context.addIssue({
        code: "custom",
        message: "baseUrl must not contain credentials",
        path: ["baseUrl"],
      });
    }
    if (url.search !== "" || url.hash !== "") {
      context.addIssue({
        code: "custom",
        message: "baseUrl must not contain a query string or fragment",
        path: ["baseUrl"],
      });
    }
    if (url.protocol === "http:" && !value.allowInsecureHttp) {
      context.addIssue({
        code: "custom",
        message: "plain HTTP requires allowInsecureHttp: true",
        path: ["baseUrl"],
      });
    }

    const basePath = url.pathname.endsWith("/") ? url.pathname : `${url.pathname}/`;
    const seen = new Set<string>();
    for (const [index, prefix] of value.allowedPathPrefixes.entries()) {
      if (!prefix.startsWith("/")) {
        context.addIssue({
          code: "custom",
          message: "allowedPathPrefixes entries must start with /",
          path: ["allowedPathPrefixes", index],
        });
      }
      if (prefix.includes("?") || prefix.includes("#") || prefix.includes("\\")) {
        context.addIssue({
          code: "custom",
          message: "allowedPathPrefixes entries must be plain path prefixes",
          path: ["allowedPathPrefixes", index],
        });
      }
      if (!prefix.startsWith(basePath)) {
        context.addIssue({
          code: "custom",
          message: `allowedPathPrefixes entries must stay under the baseUrl path (${basePath})`,
          path: ["allowedPathPrefixes", index],
        });
      }
      if (seen.has(prefix)) {
        context.addIssue({
          code: "custom",
          message: "allowedPathPrefixes entries must be unique",
          path: ["allowedPathPrefixes", index],
        });
      }
      seen.add(prefix);
    }

    if (new Set(value.allowedMethods).size !== value.allowedMethods.length) {
      context.addIssue({
        code: "custom",
        message: "allowedMethods must be unique",
        path: ["allowedMethods"],
      });
    }
  });

export type RestConfig = z.infer<typeof restConfigSchema>;

function describeIssues(error: z.ZodError): ReadonlyArray<Record<string, unknown>> {
  return error.issues.map((issue) => ({
    path: issue.path.join("."),
    message: issue.message,
  }));
}

export const restConfigValidator: ConfigValidator<RestConfig> = {
  parse(input: unknown): RestConfig {
    const result = restConfigSchema.safeParse(input);
    if (!result.success) {
      throw new RakeError("RAKE_CONFIG_INVALID", "Invalid REST connector configuration", {
        context: { issues: describeIssues(result.error) },
      });
    }
    return result.data;
  },
  toJsonSchema(): JsonSchema {
    return z.toJSONSchema(restConfigSchema, { unrepresentable: "any" }) as JsonSchema;
  },
};
