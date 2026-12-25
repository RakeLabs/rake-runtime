import { type ConfigValidator, type JsonSchema, RakeError } from "@rake/connector-sdk";
import { z } from "zod";

const MEBIBYTE = 1024 * 1024;

/** Filesystem connector configuration. */
export const filesystemConfigSchema = z
  .object({
    root: z.string().min(1).describe("Directory the connector is confined to."),
    followSymlinks: z
      .boolean()
      .default(false)
      .describe("Resolve symlinks, but only when the real target stays inside the root."),
    includeHidden: z
      .boolean()
      .default(false)
      .describe("Include dot-prefixed entries in list results by default."),
    maxReadBytes: z
      .number()
      .int()
      .positive()
      .max(1024 * MEBIBYTE)
      .default(64 * MEBIBYTE)
      .describe("Maximum bytes a single read may return."),
    maxWriteBytes: z
      .number()
      .int()
      .positive()
      .max(1024 * MEBIBYTE)
      .default(64 * MEBIBYTE)
      .describe("Maximum bytes a single write may accept."),
    maxListEntries: z
      .number()
      .int()
      .positive()
      .max(1_000_000)
      .default(10_000)
      .describe("Maximum entries a single list call may return."),
  })
  .strict();

export type FilesystemConfig = z.infer<typeof filesystemConfigSchema>;

function describeIssues(error: z.ZodError): ReadonlyArray<Record<string, unknown>> {
  return error.issues.map((issue) => ({
    path: issue.path.join("."),
    message: issue.message,
  }));
}

export const filesystemConfigValidator: ConfigValidator<FilesystemConfig> = {
  parse(input: unknown): FilesystemConfig {
    const result = filesystemConfigSchema.safeParse(input);
    if (!result.success) {
      throw new RakeError("RAKE_CONFIG_INVALID", "Invalid filesystem connector configuration", {
        context: { issues: describeIssues(result.error) },
      });
    }
    return result.data;
  },
  toJsonSchema(): JsonSchema {
    return z.toJSONSchema(filesystemConfigSchema) as JsonSchema;
  },
};
