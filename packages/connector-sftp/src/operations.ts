import { RakeError } from "@rake/connector-sdk";
import { z } from "zod";

export const listInputSchema = z
  .object({
    path: z.string().default("."),
    recursive: z.boolean().default(false),
    includeHidden: z.boolean().optional(),
  })
  .strict();

export type ListInput = z.input<typeof listInputSchema>;
export type ListInputParsed = z.output<typeof listInputSchema>;

export const statInputSchema = z.object({ path: z.string().min(1) }).strict();
export type StatInput = z.input<typeof statInputSchema>;
export type StatInputParsed = z.output<typeof statInputSchema>;

export const readInputSchema = z
  .object({
    path: z.string().min(1),
    start: z.number().int().nonnegative().optional(),
    end: z.number().int().nonnegative().optional(),
  })
  .strict();
export type ReadInput = z.input<typeof readInputSchema>;
export type ReadInputParsed = z.output<typeof readInputSchema>;

const BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/;

/** True when `value` is valid base64 once whitespace is ignored. */
function isValidBase64(value: string): boolean {
  const normalized = value.replace(/\s+/gu, "");
  return normalized.length % 4 === 0 && BASE64_PATTERN.test(normalized);
}

export const writeInputSchema = z
  .object({
    path: z.string().min(1).describe("Destination path relative to the configured remote root."),
    data: z.string().describe("File content. Text by default; base64 when encoding is base64."),
    encoding: z
      .enum(["utf8", "base64"])
      .default("utf8")
      .describe("How the `data` string is decoded before writing."),
    overwrite: z
      .boolean()
      .default(false)
      .describe("Replace an existing file instead of failing with RAKE_OPERATION_FAILED."),
    createParents: z
      .boolean()
      .default(false)
      .describe("Create missing parent directories beneath the remote root."),
    atomic: z
      .boolean()
      .default(true)
      .describe("Write to a temporary path and rename it into place."),
  })
  .strict()
  .superRefine((value, context) => {
    if (value.encoding === "base64" && !isValidBase64(value.data)) {
      context.addIssue({
        code: "custom",
        message: "data must be valid base64",
        path: ["data"],
      });
    }
  });

export type WriteInput = z.input<typeof writeInputSchema>;
export type WriteInputParsed = z.output<typeof writeInputSchema>;

export interface WriteResult {
  /** POSIX-style path relative to the configured remote root. */
  readonly path: string;
  readonly bytesWritten: number;
  readonly created: boolean;
  readonly overwritten: boolean;
}

export const deleteInputSchema = z
  .object({
    path: z.string().min(1).describe("Path to remove, relative to the configured remote root."),
    recursive: z
      .boolean()
      .default(false)
      .describe("Remove a non-empty directory and everything beneath it."),
    missingOk: z
      .boolean()
      .default(false)
      .describe("Return deleted: false for a missing path instead of failing."),
  })
  .strict();

export type DeleteInput = z.input<typeof deleteInputSchema>;
export type DeleteInputParsed = z.output<typeof deleteInputSchema>;

export interface DeleteResult {
  /** POSIX-style path relative to the configured remote root. */
  readonly path: string;
  readonly deleted: boolean;
}

export type FileEntryType = "file" | "directory" | "symlink" | "other";

export interface FileEntry {
  readonly name: string;
  /** POSIX-style path relative to the configured remote root. */
  readonly path: string;
  readonly type: FileEntryType;
  readonly size: number;
  /** ISO-8601 modification time. */
  readonly modifiedAt: string;
}

export interface FileStat extends FileEntry {
  /** Raw POSIX permission bits. */
  readonly mode: number;
}

export interface ListResult {
  readonly path: string;
  readonly entries: readonly FileEntry[];
}

/** Parses operation input, converting schema failures into RakeError. */
export function parseInput<S extends z.ZodType>(
  schema: S,
  input: unknown,
  operation: string,
): z.output<S> {
  const result = schema.safeParse(input);
  if (!result.success) {
    throw new RakeError("RAKE_INVALID_INPUT", `Invalid input for SFTP operation "${operation}"`, {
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
