import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

/** Absolute path to the repository root, independent of the process cwd. */
export const repositoryRoot = fileURLToPath(new URL("../../..", import.meta.url));

export interface ProcessResult {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
}

export interface RunNodeOptions {
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  /** Written to stdin and then closed. Omit to leave stdin ignored. */
  readonly stdin?: string;
  /** Kills the child and rejects when exceeded. Default: 30 seconds. */
  readonly timeoutMs?: number;
}

/**
 * Runs the current Node.js executable with `args` and captures both streams.
 *
 * The helper intentionally uses the real process boundary so tests exercise the
 * same entrypoint, module resolution, signal handling, and exit codes a user
 * gets. It is used for the built CLI and the runnable examples.
 */
export function runNode(
  args: readonly string[],
  options: RunNodeOptions = {},
): Promise<ProcessResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [...args], {
      cwd: options.cwd,
      env: { ...process.env, ...options.env },
      stdio: [options.stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      windowsHide: true,
    });

    let stdout = "";
    let stderr = "";
    let settled = false;

    const settle = (action: () => void): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      action();
    };

    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      settle(() =>
        reject(
          new Error(
            `Process timed out after ${String(options.timeoutMs ?? 30_000)} ms\n` +
              `args: ${args.join(" ")}\nstdout:\n${stdout}\nstderr:\n${stderr}`,
          ),
        ),
      );
    }, options.timeoutMs ?? 30_000);

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      stderr += chunk;
    });

    child.once("error", (error) => {
      settle(() => reject(error));
    });
    child.once("close", (code, signal) => {
      settle(() => resolve({ code, signal, stdout, stderr }));
    });

    if (options.stdin !== undefined) {
      child.stdin?.end(options.stdin);
    }
  });
}

/** Splits non-empty output lines and parses each as JSON. */
export function parseJsonLines(text: string): unknown[] {
  return text
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as unknown);
}
