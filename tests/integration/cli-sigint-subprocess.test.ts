import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const repositoryRoot = fileURLToPath(new URL("../..", import.meta.url));
const cliBin = path.join(repositoryRoot, "packages", "cli", "bin", "rake.mjs");
const cliBuilt = existsSync(path.join(repositoryRoot, "packages", "cli", "dist", "cli.js"));

// Windows does not deliver SIGINT to a child process the way POSIX does, and the
// built CLI is only available after `pnpm build`.
const describePosix = describe.skipIf(process.platform === "win32" || !cliBuilt);

interface ExitResult {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
}

function listen(server: Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        reject(new Error("Expected a TCP address"));
        return;
      }
      resolve(address.port);
    });
  });
}

describePosix("CLI SIGINT in a child process", () => {
  let tempDir: string | undefined;
  let server: Server | undefined;
  let requestArrived: Promise<void> | undefined;
  let requestClosed: Promise<void> | undefined;

  beforeAll(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), "rake-cli-sigint-"));

    let notifyRequest: (() => void) | undefined;
    let notifyClosed: (() => void) | undefined;
    requestArrived = new Promise<void>((resolve) => {
      notifyRequest = resolve;
    });
    requestClosed = new Promise<void>((resolve) => {
      notifyClosed = resolve;
    });

    server = createServer((request) => {
      // Never respond: the CLI must abort the in-flight request on SIGINT.
      notifyRequest?.();
      request.once("close", () => {
        notifyClosed?.();
      });
    });
    const port = await listen(server);

    await writeFile(
      path.join(tempDir, "config.json"),
      JSON.stringify({
        connectors: ["rest"],
        sources: {
          api: {
            connector: "rest",
            config: {
              baseUrl: `http://127.0.0.1:${String(port)}`,
              allowInsecureHttp: true,
              allowedPathPrefixes: ["/slow"],
              allowedMethods: ["GET"],
              timeoutMs: 30_000,
            },
          },
        },
      }),
      "utf8",
    );
  });

  afterAll(async () => {
    server?.closeAllConnections();
    if (server !== undefined) {
      await new Promise<void>((resolve, reject) => {
        server?.close((error) => {
          if (error) {
            reject(error);
          } else {
            resolve();
          }
        });
      });
    }
    if (tempDir !== undefined) {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("exits with code 130 and reports RAKE_ABORTED", async () => {
    if (tempDir === undefined || requestArrived === undefined || requestClosed === undefined) {
      throw new Error("SIGINT subprocess fixture was not initialized");
    }

    const child = spawn(
      process.execPath,
      [
        cliBin,
        "run",
        "--config",
        "config.json",
        "--source",
        "api",
        "--operation",
        "request",
        "--input",
        JSON.stringify({ path: "/slow" }),
      ],
      { cwd: tempDir, stdio: ["ignore", "pipe", "pipe"] },
    );

    let stderr = "";
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      stderr += chunk;
    });

    const exited = new Promise<ExitResult>((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (code, signal) => {
        resolve({ code, signal });
      });
    });

    try {
      await requestArrived;
      expect(child.kill("SIGINT")).toBe(true);

      const result = await exited;
      expect(result).toEqual({ code: 130, signal: null });
      await expect(requestClosed).resolves.toBeUndefined();

      const payloads = stderr
        .split(/\r?\n/)
        .filter((line) => line.trim().length > 0)
        .map((line) => {
          try {
            return JSON.parse(line) as unknown;
          } catch {
            return undefined;
          }
        });
      expect(payloads).toContainEqual(expect.objectContaining({ code: "RAKE_ABORTED" }));
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
    }
  });
});
