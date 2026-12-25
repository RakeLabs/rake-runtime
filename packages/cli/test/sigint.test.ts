import { createServer, type Server } from "node:http";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runCli } from "../src/cli.js";
import { createRecordingIo, makeTempDir } from "./helpers.js";

interface Fixture {
  readonly dir: string;
  readonly configPath: string;
}

let temp: { dir: string; cleanup: () => Promise<void> };
let fixture: Fixture;
let server: Server;
let baseUrl: string;

function listen(serverToStart: Server): Promise<number> {
  return new Promise((resolve, reject) => {
    serverToStart.once("error", reject);
    serverToStart.listen(0, "127.0.0.1", () => {
      const address = serverToStart.address();
      if (address === null || typeof address === "string") {
        reject(new Error("Expected a TCP address"));
        return;
      }
      resolve(address.port);
    });
  });
}

function closeServer(serverToClose: Server): Promise<void> {
  serverToClose.closeAllConnections();
  return new Promise((resolve, reject) => {
    serverToClose.close((error) => {
      if (error) {
        reject(error);
      } else {
        resolve();
      }
    });
  });
}

beforeAll(async () => {
  temp = await makeTempDir();
  server = createServer((request, response) => {
    // Never respond: the CLI must abort the in-flight request on SIGINT.
    request.on("close", () => {
      response.destroy();
    });
  });
  const port = await listen(server);
  baseUrl = `http://127.0.0.1:${String(port)}`;

  const configPath = path.join(temp.dir, "config.json");
  await writeFile(
    configPath,
    JSON.stringify({
      connectors: ["rest"],
      sources: {
        api: {
          connector: "rest",
          config: {
            baseUrl,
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
  fixture = { dir: temp.dir, configPath };
});

afterAll(async () => {
  await closeServer(server);
  await temp.cleanup();
});

describe("SIGINT handling", () => {
  it("aborts the in-flight operation, removes the handler, and exits 130", async () => {
    const baseline = process.listenerCount("SIGINT");
    const before = new Set(process.listeners("SIGINT"));
    const io = createRecordingIo({ cwd: fixture.dir });
    const requestArrived = new Promise<void>((resolve) => {
      server.once("request", () => {
        resolve();
      });
    });
    const requestClosed = new Promise<void>((resolve) => {
      server.once("request", (request) => {
        request.once("close", () => {
          resolve();
        });
      });
    });

    const running = runCli(
      [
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
      { io, handleSigint: true },
    );

    await requestArrived;
    expect(process.listenerCount("SIGINT")).toBe(baseline + 1);
    const added = process.listeners("SIGINT").filter((listener) => !before.has(listener));
    expect(added).toHaveLength(1);
    added[0]?.("SIGINT");

    await expect(running).resolves.toBe(130);
    await expect(requestClosed).resolves.toBeUndefined();
    expect(process.listenerCount("SIGINT")).toBe(baseline);
    expect(JSON.parse(io.stderrLines[0] ?? "")).toMatchObject({ code: "RAKE_ABORTED" });
  });
});
