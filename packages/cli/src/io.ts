/**
 * CLI input/output plumbing.
 *
 * Commands never touch `process` directly. Tests pass a recording implementation
 * so output, errors, and exit codes can be asserted deterministically.
 */

import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { RakeError } from "@rake/connector-sdk";

/** Maximum bytes accepted from `--input-file` and stdin. */
export const MAX_INPUT_BYTES = 1024 * 1024;

/** Where a command writes and which environment it sees. */
export interface CliIo {
  readonly stdout: (line: string) => void;
  readonly stderr: (line: string) => void;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  /** Reads all of stdin. Only called when `--input -` is requested. */
  readonly readStdin: () => Promise<string>;
}

/** Writes to the real process streams. */
export function createProcessIo(): CliIo {
  return {
    stdout: (line) => {
      process.stdout.write(`${line}\n`);
    },
    stderr: (line) => {
      process.stderr.write(`${line}\n`);
    },
    cwd: process.cwd(),
    env: process.env,
    readStdin: async () => {
      const chunks: Buffer[] = [];
      let total = 0;
      for await (const chunk of process.stdin) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
        total += buffer.byteLength;
        if (total > MAX_INPUT_BYTES) {
          throw new RakeError(
            "RAKE_LIMIT_EXCEEDED",
            `Standard input exceeds ${String(MAX_INPUT_BYTES)} bytes`,
            { context: { bytes: total, limit: MAX_INPUT_BYTES } },
          );
        }
        chunks.push(buffer);
      }
      return Buffer.concat(chunks).toString("utf8");
    },
  };
}

/** Reads a bounded UTF-8 file. */
export async function readTextFile(filePath: string, label: string): Promise<string> {
  let size: number;
  try {
    const info = await stat(filePath);
    if (!info.isFile()) {
      throw new RakeError("RAKE_CONFIG_INVALID", `${label} is not a file`, {
        context: { path: filePath },
      });
    }
    size = info.size;
  } catch (error) {
    if (error instanceof RakeError) {
      throw error;
    }
    throw new RakeError("RAKE_CONFIG_INVALID", `Could not read ${label}`, {
      cause: error,
      context: { path: filePath },
    });
  }
  if (size > MAX_INPUT_BYTES) {
    throw new RakeError(
      "RAKE_LIMIT_EXCEEDED",
      `${label} exceeds ${String(MAX_INPUT_BYTES)} bytes`,
      {
        context: { path: filePath, bytes: size, limit: MAX_INPUT_BYTES },
      },
    );
  }
  try {
    return await readFile(filePath, "utf8");
  } catch (error) {
    throw new RakeError("RAKE_CONFIG_INVALID", `Could not read ${label}`, {
      cause: error,
      context: { path: filePath },
    });
  }
}

/** Resolves a user path against the CLI working directory. */
export function resolveInputPath(io: CliIo, inputPath: string): string {
  return path.resolve(io.cwd, inputPath);
}

export type JsonInputSource =
  | { readonly kind: "inline"; readonly value: string }
  | { readonly kind: "file"; readonly value: string }
  | { readonly kind: "stdin" };

/** Determines the single JSON input source a command was given. */
export function jsonInputSource(
  inline: string | undefined,
  file: string | undefined,
): JsonInputSource | undefined {
  if (inline !== undefined && file !== undefined) {
    throw new RakeError("RAKE_INVALID_INPUT", "Use either --input or --input-file, not both");
  }
  if (inline === "-" && file !== undefined) {
    throw new RakeError("RAKE_INVALID_INPUT", "Use either --input or --input-file, not both");
  }
  if (inline !== undefined) {
    return inline === "-" ? { kind: "stdin" } : { kind: "inline", value: inline };
  }
  if (file !== undefined) {
    return file === "-" ? { kind: "stdin" } : { kind: "file", value: file };
  }
  return undefined;
}

/** Reads and JSON-parses a bounded input payload. */
export async function readJsonInput(io: CliIo, source: JsonInputSource): Promise<unknown> {
  let text: string;
  switch (source.kind) {
    case "inline":
      text = source.value;
      break;
    case "stdin":
      text = await io.readStdin();
      break;
    case "file":
      text = await readTextFile(resolveInputPath(io, source.value), "Input file");
      break;
  }
  if (Buffer.byteLength(text, "utf8") > MAX_INPUT_BYTES) {
    throw new RakeError(
      "RAKE_LIMIT_EXCEEDED",
      `JSON input exceeds ${String(MAX_INPUT_BYTES)} bytes`,
      { context: { limit: MAX_INPUT_BYTES } },
    );
  }
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    throw new RakeError("RAKE_INVALID_INPUT", "Input is not valid JSON", { cause: error });
  }
}
