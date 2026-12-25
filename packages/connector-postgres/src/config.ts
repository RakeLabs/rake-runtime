import { type ConfigValidator, type JsonSchema, RakeError } from "@rake/connector-sdk";
import { z } from "zod";

const secretReference = z
  .string()
  .min(1)
  .describe("Reference resolved through the runtime secret provider; never the secret itself.");

/** PostgreSQL connector configuration. */
export const postgresConfigSchema = z
  .object({
    host: z.string().min(1).describe("PostgreSQL host name or IP address."),
    port: z.number().int().min(1).max(65_535).default(5432).describe("PostgreSQL TCP port."),
    database: z.string().min(1).describe("Database name."),
    user: z.string().min(1).describe("Database role name."),
    password: z
      .string()
      .min(1)
      .optional()
      .describe("Inline password. Discouraged; prefer passwordSecret."),
    passwordSecret: secretReference.optional(),
    ssl: z
      .boolean()
      .default(false)
      .describe("Use TLS for the PostgreSQL connection. Prefer enabling this outside localhost."),
    sslRejectUnauthorized: z
      .boolean()
      .default(true)
      .describe(
        "Verify the server certificate when ssl is enabled. Disabling this is insecure and should be limited to development.",
      ),
    maxConnections: z
      .number()
      .int()
      .positive()
      .max(50)
      .default(4)
      .describe("Maximum pooled connections. Queries beyond this wait for a free connection."),
    connectionTimeoutMs: z
      .number()
      .int()
      .positive()
      .max(120_000)
      .default(10_000)
      .describe("Maximum time to wait for a pooled connection."),
    idleTimeoutMs: z
      .number()
      .int()
      .nonnegative()
      .max(600_000)
      .default(30_000)
      .describe("How long an idle pooled connection is kept before being closed."),
    statementTimeoutMs: z
      .number()
      .int()
      .positive()
      .max(600_000)
      .default(30_000)
      .describe("Server-side statement timeout, and client query timeout, applied to every query."),
    batchSize: z
      .number()
      .int()
      .positive()
      .max(10_000)
      .default(256)
      .describe("Rows fetched per cursor read while streaming a query."),
    maxRows: z
      .number()
      .int()
      .positive()
      .max(10_000_000)
      .default(100_000)
      .describe("Maximum rows a single streamed query may return."),
    maxExecuteRows: z
      .number()
      .int()
      .positive()
      .max(1_000_000)
      .default(10_000)
      .describe(
        "Maximum rowCount accepted from execute. execute buffers its result in the driver; use query for large result sets.",
      ),
    applicationName: z
      .string()
      .min(1)
      .max(63)
      .default("rake-runtime")
      .describe("PostgreSQL application_name set on pooled connections."),
  })
  .strict()
  .superRefine((value, context) => {
    if (value.password !== undefined && value.passwordSecret !== undefined) {
      context.addIssue({
        code: "custom",
        message: "configure at most one of password or passwordSecret",
        path: ["password"],
      });
    }
    if (value.sslRejectUnauthorized === false && value.ssl === false) {
      context.addIssue({
        code: "custom",
        message: "sslRejectUnauthorized has no effect unless ssl is enabled",
        path: ["sslRejectUnauthorized"],
      });
    }
  });

export type PostgresConfig = z.infer<typeof postgresConfigSchema>;

function describeIssues(error: z.ZodError): ReadonlyArray<Record<string, unknown>> {
  return error.issues.map((issue) => ({
    path: issue.path.join("."),
    message: issue.message,
  }));
}

export const postgresConfigValidator: ConfigValidator<PostgresConfig> = {
  parse(input: unknown): PostgresConfig {
    const result = postgresConfigSchema.safeParse(input);
    if (!result.success) {
      throw new RakeError("RAKE_CONFIG_INVALID", "Invalid PostgreSQL connector configuration", {
        context: { issues: describeIssues(result.error) },
      });
    }
    return result.data;
  },
  toJsonSchema(): JsonSchema {
    return z.toJSONSchema(postgresConfigSchema) as JsonSchema;
  },
};
