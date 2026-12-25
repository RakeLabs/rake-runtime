import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { CliIo } from "../src/io.js";

export interface RecordingIo extends CliIo {
  readonly stdoutLines: string[];
  readonly stderrLines: string[];
}

/** Creates an in-memory IO bound to a fixed working directory. */
export function createRecordingIo(options: {
  readonly cwd: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly stdin?: string;
}): RecordingIo {
  const stdoutLines: string[] = [];
  const stderrLines: string[] = [];
  return {
    stdoutLines,
    stderrLines,
    stdout: (line) => {
      stdoutLines.push(line);
    },
    stderr: (line) => {
      stderrLines.push(line);
    },
    cwd: options.cwd,
    env: options.env ?? {},
    readStdin: async () => options.stdin ?? "",
  };
}

/** Creates a temporary directory and returns a cleanup function. */
export async function makeTempDir(): Promise<{ dir: string; cleanup: () => Promise<void> }> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "rake-cli-test-"));
  return {
    dir,
    cleanup: async () => {
      await rm(dir, { recursive: true, force: true });
    },
  };
}
