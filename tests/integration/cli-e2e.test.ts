import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  parseJsonLines,
  repositoryRoot,
  runNode,
  type ProcessResult,
} from "./helpers/subprocess.js";

/**
 * End-to-end coverage of the shipped CLI artifact.
 *
 * Every case spawns `packages/cli/bin/rake.mjs`, so it exercises the built
 * `dist/` output, real argument parsing, process stdio, environment secrets,
 * exit codes, and connector/query wiring exactly as an installed user would.
 * The suite skips when `pnpm build` has not produced the CLI bundle.
 */

const cliBin = path.join(repositoryRoot, "packages", "cli", "bin", "rake.mjs");
const cliBuilt = existsSync(path.join(repositoryRoot, "packages", "cli", "dist", "cli.js"));
const describeCli = describe.skipIf(!cliBuilt);

interface Fixture {
  readonly dir: string;
  readonly dataDir: string;
  readonly configPath: string;
  readonly restConfigPath: string;
  readonly authConfigPath: string;
  readonly slowConfigPath: string;
  readonly secretConfigPath: string;
}

let fixture: Fixture;
let tempDir: string;
let server: Server;
let serverClosed: Promise<void>;
let lastAuthorization: string | undefined;

function cli(args: readonly string[], stdin?: string): Promise<ProcessResult> {
  return runNode([cliBin, ...args], {
    cwd: fixture.dir,
    ...(stdin === undefined ? {} : { stdin }),
  });
}

function stdoutJson(result: ProcessResult): unknown {
  return JSON.parse(result.stdout) as unknown;
}

function stderrJson(result: ProcessResult): unknown {
  const line = result.stderr
    .split(/\r?\n/u)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
    .at(-1);
  return line === undefined ? undefined : (JSON.parse(line) as unknown);
}

function listen(listening: Server): Promise<number> {
  return new Promise((resolve, reject) => {
    listening.once("error", reject);
    listening.listen(0, "127.0.0.1", () => {
      const address = listening.address();
      if (address === null || typeof address === "string") {
        reject(new Error("Expected a TCP address"));
        return;
      }
      resolve(address.port);
    });
  });
}

beforeAll(async () => {
  tempDir = await mkdtemp(path.join(os.tmpdir(), "rake-cli-e2e-"));
  const dataDir = path.join(tempDir, "data");
  await mkdir(dataDir, { recursive: true });
  await writeFile(
    path.join(dataDir, "people.csv"),
    "id,name,team\n1,Ada,platform\n2,Grace,data\n3,Linus,runtime\n",
    "utf8",
  );
  await writeFile(path.join(dataDir, "large.txt"), "x".repeat(200_000), "utf8");
  await writeFile(
    path.join(dataDir, "orders.jsonl"),
    [
      '{"orderId":1,"person_id":1,"amount":10.5}',
      '{"orderId":2,"person_id":2,"amount":20}',
      '{"orderId":3,"person_id":1,"amount":5}',
    ].join("\n"),
    "utf8",
  );
  await writeFile(path.join(dataDir, "headerless.csv"), "Ada;platform\nGrace;data\n", "utf8");
  await writeFile(path.join(dataDir, "broken.csv"), 'id,name\n1,"unterminated\n', "utf8");
  const headerlessPath = path.join(dataDir, "headerless.csv");
  await writeFile(
    path.join(tempDir, "file-headerless.json"),
    JSON.stringify({
      path: "headerless.csv",
      format: "csv",
      csv: { delimiter: ";", header: false },
    }),
    "utf8",
  );
  await writeFile(
    path.join(tempDir, "file-direct.json"),
    JSON.stringify({
      path: headerlessPath,
      format: "csv",
      directPath: headerlessPath,
      csv: { delimiter: ";", header: false },
    }),
    "utf8",
  );
  await writeFile(
    path.join(tempDir, "file-unknown.json"),
    JSON.stringify({ path: "people.csv", delimiter: ";" }),
    "utf8",
  );
  await writeFile(
    path.join(tempDir, "file-missing-path.json"),
    JSON.stringify({ format: "csv" }),
    "utf8",
  );
  await writeFile(path.join(tempDir, "file-broken.json"), "{not json", "utf8");
  await writeFile(path.join(tempDir, "outside.csv"), "id,name,team\n9,Mallory,outside\n", "utf8");
  await writeFile(path.join(tempDir, "input.json"), JSON.stringify({ path: "." }), "utf8");
  await writeFile(
    path.join(tempDir, "query.sql"),
    "SELECT team, count(*) AS n FROM people GROUP BY team ORDER BY team",
    "utf8",
  );

  const configPath = path.join(tempDir, "config.json");
  await writeFile(
    configPath,
    JSON.stringify({
      connectors: ["filesystem"],
      sources: {
        data: { connector: "filesystem", config: { root: dataDir } },
        hidden: { connector: "filesystem", config: { root: dataDir, includeHidden: true } },
      },
    }),
    "utf8",
  );

  server = createServer((request, response) => {
    if (request.url === "/hello") {
      lastAuthorization = request.headers.authorization;
      response.writeHead(200, { "content-type": "application/json" });
      response.end('{"hello":"world"}');
      return;
    }
    if (request.url === "/slow") {
      // Deliberately never respond; the CLI deadline must abort the request.
      return;
    }
    response.writeHead(404, { "content-type": "text/plain" });
    response.end("missing");
  });
  const port = await listen(server);
  serverClosed = new Promise<void>((resolve) => {
    server.once("close", () => {
      resolve();
    });
  });

  const restConfigPath = path.join(tempDir, "rest.json");
  await writeFile(
    restConfigPath,
    JSON.stringify({
      connectors: ["rest"],
      sources: {
        api: {
          connector: "rest",
          config: {
            baseUrl: `http://127.0.0.1:${String(port)}/`,
            allowInsecureHttp: true,
            allowedPathPrefixes: ["/hello"],
            allowedMethods: ["GET"],
            timeoutMs: 5_000,
          },
        },
      },
    }),
    "utf8",
  );

  const secretConfigPath = path.join(tempDir, "secret.json");
  await writeFile(
    secretConfigPath,
    JSON.stringify({
      connectors: ["postgres"],
      sources: {
        db: {
          connector: "postgres",
          config: {
            host: "127.0.0.1",
            database: "analytics",
            user: "reader",
            passwordSecret: "db-password",
          },
        },
      },
      secrets: { "db-password": { env: "RAKE_E2E_UNSET_SECRET" } },
    }),
    "utf8",
  );

  const slowConfigPath = path.join(tempDir, "slow.json");
  await writeFile(
    slowConfigPath,
    JSON.stringify({
      connectors: ["rest"],
      sources: {
        api: {
          connector: "rest",
          config: {
            baseUrl: `http://127.0.0.1:${String(port)}/`,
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

  const authConfigPath = path.join(tempDir, "auth.json");
  await writeFile(
    authConfigPath,
    JSON.stringify({
      connectors: ["rest"],
      sources: {
        api: {
          connector: "rest",
          config: {
            baseUrl: `http://127.0.0.1:${String(port)}/`,
            allowInsecureHttp: true,
            allowedPathPrefixes: ["/hello"],
            allowedMethods: ["GET"],
            auth: { type: "bearer", tokenSecret: "api-token" },
            timeoutMs: 5_000,
          },
        },
      },
      secrets: { "api-token": { env: "RAKE_E2E_API_TOKEN" } },
    }),
    "utf8",
  );

  await writeFile(path.join(tempDir, "too-big.json"), "x".repeat(1024 * 1024 + 1), "utf8");
  await writeFile(path.join(tempDir, "bad.json"), JSON.stringify({ nope: true }), "utf8");
  await writeFile(path.join(tempDir, "broken.json"), "{not json", "utf8");

  await writeFile(
    path.join(tempDir, "plugin.mjs"),
    `export const connector = {
  manifest: {
    id: "plugin-test",
    name: "Plugin Test",
    version: "1.0.0",
    apiVersion: "1.0.0",
    family: "custom",
    capabilities: ["custom.ping"],
    configSchema: { type: "object" },
    operations: [
      {
        name: "ping",
        description: "Returns pong",
        streaming: false,
        requiredCapabilities: ["custom.ping"]
      }
    ]
  },
  validateConfig(input) {
    if (typeof input !== "object" || input === null) {
      throw new Error("plugin config must be an object");
    }
    return input;
  },
  async create() {
    return {
      connect: async () => {},
      execute: async () => "pong",
      healthCheck: async () => ({ status: "healthy" }),
      close: async () => {}
    };
  }
};
`,
    "utf8",
  );
  await writeFile(
    path.join(tempDir, "plugin.json"),
    JSON.stringify({
      connectors: ["plugin-test"],
      sources: { p: { connector: "plugin-test", config: {} } },
    }),
    "utf8",
  );

  await writeFile(
    path.join(tempDir, "scan-plugin.mjs"),
    `const rows = [
  { person_id: 1, amount: 10.5 },
  { person_id: 2, amount: 20 },
  { person_id: 1, amount: 5 },
  { person_id: 3, amount: 1 },
];
export const connector = {
  manifest: {
    id: "scan-test",
    name: "Scan Test",
    version: "1.0.0",
    apiVersion: "1.0.0",
    family: "database",
    capabilities: ["dataset.scan"],
    configSchema: { type: "object" },
    operations: [
      {
        name: "scan",
        description: "Yields synthetic rows using the caller scan descriptor",
        streaming: true,
        requiredCapabilities: ["dataset.scan"],
      },
    ],
  },
  validateConfig(input) {
    if (typeof input !== "object" || input === null) {
      throw new Error("scan plugin config must be an object");
    }
    return input;
  },
  async create() {
    return {
      connect: async () => {},
      execute: async () => {
        throw new Error("execute is not supported");
      },
      stream(operation, input) {
        if (operation !== "scan") {
          throw new Error("unexpected operation " + operation);
        }
        const columns = input.columns ?? ["person_id", "amount"];
        const predicates = input.where ?? [];
        const maxRows = input.maxRows ?? rows.length;
        return (async function* () {
          let emitted = 0;
          for (const row of rows) {
            const matches = predicates.every((predicate) => {
              const value = row[predicate.column];
              if (predicate.op === "=") return value === predicate.value;
              if (predicate.op === "<>") return value !== predicate.value;
              if (predicate.op === "<") return value < predicate.value;
              if (predicate.op === "<=") return value <= predicate.value;
              if (predicate.op === ">") return value > predicate.value;
              if (predicate.op === ">=") return value >= predicate.value;
              throw new Error("unsupported operator " + predicate.op);
            });
            if (!matches || emitted >= maxRows) {
              continue;
            }
            const projected = {};
            for (const column of columns) {
              projected[column] = row[column];
            }
            emitted += 1;
            yield projected;
          }
        })();
      },
      healthCheck: async () => ({ status: "healthy" }),
      close: async () => {},
    };
  },
};
`,
    "utf8",
  );
  await writeFile(
    path.join(tempDir, "scan-config.json"),
    JSON.stringify({
      connectors: ["filesystem", "scan-test"],
      sources: {
        data: { connector: "filesystem", config: { root: dataDir } },
        warehouse: { connector: "scan-test", config: {} },
      },
    }),
    "utf8",
  );
  await writeFile(
    path.join(tempDir, "scan.json"),
    JSON.stringify({
      table: "orders",
      columns: ["person_id", "amount"],
      where: [{ column: "amount", op: ">=", value: 6 }],
      maxRows: 100,
    }),
    "utf8",
  );
  await writeFile(
    path.join(tempDir, "scan-invalid.json"),
    JSON.stringify({ table: "orders", extra: true }),
    "utf8",
  );
  await writeFile(path.join(tempDir, "scan-broken.json"), "{not json", "utf8");

  fixture = {
    dir: tempDir,
    dataDir,
    configPath,
    restConfigPath,
    authConfigPath,
    slowConfigPath,
    secretConfigPath,
  };
});

afterAll(async () => {
  server?.closeAllConnections();
  if (server !== undefined) {
    server.close();
    await serverClosed;
  }
  if (tempDir !== undefined) {
    await rm(tempDir, { recursive: true, force: true });
  }
});

describeCli("built CLI end to end", () => {
  it("prints usage, help, and the version", async () => {
    const noArgs = await cli([]);
    expect(noArgs.code).toBe(0);
    expect(noArgs.stdout).toContain("Rake Runtime CLI");

    const help = await cli(["--help"]);
    expect(help.code).toBe(0);
    expect(help.stdout).toContain("rake query");

    const version = await cli(["--version"]);
    expect(version.code).toBe(0);
    expect(version.stdout.trim()).toBe("0.0.0");
  });

  it("lists and inspects allow-listed connectors", async () => {
    const listed = await cli(["connectors", "list", "--json"]);
    expect(listed.code).toBe(0);
    const payload = stdoutJson(listed) as {
      connectors: { id: string; capabilities: string[]; operations: { name: string }[] }[];
    };
    expect(payload.connectors.map((entry) => entry.id)).toEqual([
      "filesystem",
      "postgres",
      "rest",
      "sftp",
    ]);
    expect(payload.connectors[0]?.capabilities).toContain("storage.read");
    expect(payload.connectors[0]?.operations.map((operation) => operation.name)).toContain("read");

    const inspected = await cli(["connectors", "inspect", "--id", "filesystem", "--json"]);
    expect(inspected.code).toBe(0);
    const detail = stdoutJson(inspected) as {
      connector: { configSchema: unknown; operations: { name: string }[] };
    };
    expect(detail.connector.configSchema).toBeTypeOf("object");
    expect(detail.connector.operations.map((operation) => operation.name)).toContain("list");

    const unknown = await cli(["connectors", "inspect", "--id", "nope"]);
    expect(unknown.code).toBe(1);
    expect(stderrJson(unknown)).toMatchObject({ code: "RAKE_CONNECTOR_NOT_FOUND" });
  });

  it("validates good configuration and rejects invalid files", async () => {
    const text = await cli(["config", "validate", "--config", "config.json"]);
    expect(text.code).toBe(0);
    expect(text.stdout).toContain("Configuration OK");
    expect(text.stdout).toContain("data (filesystem)");

    const json = await cli(["config", "validate", "--config", "config.json", "--json"]);
    expect(json.code).toBe(0);
    expect(stdoutJson(json)).toMatchObject({
      valid: true,
      connectors: ["filesystem"],
      sources: [
        { name: "data", connector: "filesystem" },
        { name: "hidden", connector: "filesystem" },
      ],
    });

    const invalid = await cli(["config", "validate", "--config", "bad.json"]);
    expect(invalid.code).toBe(1);
    expect(stderrJson(invalid)).toMatchObject({ code: "RAKE_CONFIG_INVALID" });

    const broken = await cli(["config", "validate", "--config", "broken.json"]);
    expect(broken.code).toBe(1);
    expect(stderrJson(broken)).toMatchObject({ code: "RAKE_CONFIG_INVALID" });

    const missing = await cli(["config", "validate", "--config", "does-not-exist.json"]);
    expect(missing.code).toBe(1);
    expect(stderrJson(missing)).toMatchObject({ code: "RAKE_CONFIG_INVALID" });
  });

  it("lists and health-checks sources", async () => {
    const listed = await cli(["sources", "list", "--config", "config.json", "--json"]);
    expect(listed.code).toBe(0);
    const payload = stdoutJson(listed) as {
      sources: { name: string; capabilities: string[]; operations: { name: string }[] }[];
    };
    expect(payload.sources.map((source) => source.name)).toEqual(["data", "hidden"]);
    expect(payload.sources[0]?.capabilities).toEqual([
      "storage.list",
      "storage.stat",
      "storage.read",
      "storage.write",
      "storage.delete",
    ]);
    expect(payload.sources[0]?.operations.map((operation) => operation.name)).toEqual([
      "list",
      "stat",
      "read",
      "write",
      "delete",
    ]);

    const healthy = await cli(["sources", "health", "--config", "config.json"]);
    expect(healthy.code).toBe(0);
    expect(healthy.stdout).toContain("data: healthy");
    expect(healthy.stdout).toContain("hidden: healthy");

    const healthyJson = await cli([
      "sources",
      "health",
      "--config",
      "config.json",
      "--source",
      "data",
      "--json",
    ]);
    expect(healthyJson.code).toBe(0);
    expect(stdoutJson(healthyJson)).toEqual({
      healthy: true,
      sources: [{ name: "data", status: "healthy" }],
    });
  });

  it("runs a non-streaming operation with inline, file, and stdin input", async () => {
    const inline = await cli([
      "run",
      "--config",
      "config.json",
      "--source",
      "data",
      "--operation",
      "list",
      "--input",
      JSON.stringify({ path: "." }),
    ]);
    expect(inline.code).toBe(0);
    const inlinePayload = stdoutJson(inline) as { entries: { name: string }[] };
    expect(inlinePayload.entries.map((entry) => entry.name)).toContain("people.csv");

    const fromFile = await cli([
      "run",
      "--config",
      "config.json",
      "--source",
      "data",
      "--operation",
      "list",
      "--input-file",
      "input.json",
    ]);
    expect(fromFile.code).toBe(0);

    const fromStdin = await cli(
      ["run", "--config", "config.json", "--source", "data", "--operation", "list", "--input", "-"],
      JSON.stringify({ path: "." }),
    );
    expect(fromStdin.code).toBe(0);
    expect(stdoutJson(fromStdin)).toMatchObject({ path: "." });
  });

  it("writes, reads back, and deletes a file with base64 content", async () => {
    const payload = Buffer.from("written by the CLI\n").toString("base64");
    const written = await cli([
      "run",
      "--config",
      "config.json",
      "--source",
      "data",
      "--operation",
      "write",
      "--input",
      JSON.stringify({
        path: "generated/output.txt",
        data: payload,
        encoding: "base64",
        createParents: true,
      }),
    ]);
    expect(written.code).toBe(0);
    expect(stdoutJson(written)).toEqual({
      path: "generated/output.txt",
      bytesWritten: 19,
      created: true,
      overwritten: false,
    });
    await expect(
      readFile(path.join(fixture.dataDir, "generated", "output.txt"), "utf8"),
    ).resolves.toBe("written by the CLI\n");

    const readBack = await cli([
      "run",
      "--config",
      "config.json",
      "--source",
      "data",
      "--operation",
      "read",
      "--input",
      JSON.stringify({ path: "generated/output.txt" }),
      "--stream",
    ]);
    expect(readBack.code).toBe(0);
    const chunks = parseJsonLines(readBack.stdout) as { type: string; base64: string }[];
    expect(
      Buffer.concat(chunks.map((chunk) => Buffer.from(chunk.base64, "base64"))).toString("utf8"),
    ).toBe("written by the CLI\n");

    const deleted = await cli([
      "run",
      "--config",
      "config.json",
      "--source",
      "data",
      "--operation",
      "delete",
      "--input",
      JSON.stringify({ path: "generated", recursive: true }),
    ]);
    expect(deleted.code).toBe(0);
    expect(stdoutJson(deleted)).toEqual({ path: "generated", deleted: true });
    await expect(stat(path.join(fixture.dataDir, "generated"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("streams a file and enforces the item bound", async () => {
    const streamed = await cli([
      "run",
      "--config",
      "config.json",
      "--source",
      "data",
      "--operation",
      "read",
      "--input",
      JSON.stringify({ path: "people.csv" }),
      "--stream",
    ]);
    expect(streamed.code).toBe(0);
    expect(streamed.stderr).toContain("streamed 1 item(s)");
    const chunks = parseJsonLines(streamed.stdout) as {
      type: string;
      base64: string;
    }[];
    expect(chunks).toHaveLength(1);
    expect(chunks[0]?.type).toBe("bytes");
    expect(Buffer.from(chunks[0]?.base64 ?? "", "base64").toString("utf8")).toBe(
      "id,name,team\n1,Ada,platform\n2,Grace,data\n3,Linus,runtime\n",
    );

    const bounded = await cli([
      "run",
      "--config",
      "config.json",
      "--source",
      "data",
      "--operation",
      "read",
      "--input",
      JSON.stringify({ path: "large.txt" }),
      "--stream",
      "--max-items",
      "1",
    ]);
    expect(bounded.code).toBe(1);
    expect(stderrJson(bounded)).toMatchObject({ code: "RAKE_LIMIT_EXCEEDED" });

    const unsupported = await cli([
      "run",
      "--config",
      "config.json",
      "--source",
      "data",
      "--operation",
      "list",
      "--stream",
    ]);
    expect(unsupported.code).toBe(1);
    expect(stderrJson(unsupported)).toMatchObject({ code: "RAKE_OPERATION_UNSUPPORTED" });
  });

  it("performs a real REST request through the CLI", async () => {
    const result = await cli([
      "run",
      "--config",
      "rest.json",
      "--source",
      "api",
      "--operation",
      "request",
      "--input",
      JSON.stringify({ path: "/hello" }),
    ]);
    expect(result.code).toBe(0);
    expect(stdoutJson(result)).toMatchObject({
      status: 200,
      format: "json",
      body: { hello: "world" },
    });
  });

  it("aborts an operation that exceeds its deadline", async () => {
    const result = await cli([
      "run",
      "--config",
      "slow.json",
      "--source",
      "api",
      "--operation",
      "request",
      "--input",
      JSON.stringify({ path: "/slow" }),
      "--timeout-ms",
      "100",
    ]);
    expect(result.code).toBe(1);
    expect(stderrJson(result)).toMatchObject({ code: "RAKE_TIMEOUT" });
  });

  it("enforces a query deadline and removes private staging", async () => {
    const applied = await cli([
      "query",
      "--config",
      "config.json",
      "--dataset",
      "people=data:people.csv",
      "--sql",
      "SELECT name FROM people ORDER BY name",
      "--timeout-ms",
      "10000",
    ]);
    expect(applied.code).toBe(0);
    expect(parseJsonLines(applied.stdout)).toEqual([
      { name: "Ada" },
      { name: "Grace" },
      { name: "Linus" },
    ]);

    const isolatedTemp = path.join(tempDir, "query-timeout-tmp");
    await mkdir(isolatedTemp, { recursive: true });
    const timedOut = await runNode(
      [
        cliBin,
        "query",
        "--config",
        "config.json",
        "--dataset",
        "people=data:people.csv",
        "--sql",
        "SELECT sum(a.range * b.range) FROM range(30000) a, range(30000) b",
        "--timeout-ms",
        "200",
      ],
      {
        cwd: fixture.dir,
        env: { TMPDIR: isolatedTemp, TEMP: isolatedTemp, TMP: isolatedTemp },
      },
    );
    expect(timedOut.code).toBe(1);
    expect(timedOut.stdout).toBe("");
    expect(stderrJson(timedOut)).toMatchObject({
      code: "RAKE_TIMEOUT",
      message: "Query timed out after 200ms",
      context: { timeoutMs: 200 },
    });
    expect(timedOut.stderr).not.toContain(isolatedTemp);
    expect(await readdir(isolatedTemp)).toEqual([]);

    const invalid = await cli([
      "query",
      "--config",
      "config.json",
      "--dataset",
      "people=data:people.csv",
      "--sql",
      "SELECT 1",
      "--timeout-ms",
      "0",
    ]);
    expect(invalid.code).toBe(2);
    expect(stderrJson(invalid)).toMatchObject({ code: "CLI_USAGE_ERROR" });
  });

  it("delivers configured auth without leaking the secret", async () => {
    lastAuthorization = undefined;
    const token = "super-secret-token-value";
    const result = await runNode(
      [
        cliBin,
        "run",
        "--config",
        "auth.json",
        "--source",
        "api",
        "--operation",
        "request",
        "--input",
        JSON.stringify({ path: "/hello" }),
      ],
      { cwd: fixture.dir, env: { RAKE_E2E_API_TOKEN: token } },
    );

    expect(result.code).toBe(0);
    expect(stdoutJson(result)).toMatchObject({ status: 200 });
    expect(lastAuthorization).toBe(`Bearer ${token}`);
    expect(`${result.stdout}${result.stderr}`).not.toContain(token);
  });

  it("denies paths outside the configured root", async () => {
    const read = await cli([
      "run",
      "--config",
      "config.json",
      "--source",
      "data",
      "--operation",
      "list",
      "--input",
      JSON.stringify({ path: "../" }),
    ]);
    expect(read.code).toBe(1);
    expect(stderrJson(read)).toMatchObject({ code: "RAKE_PATH_ESCAPE" });

    const query = await cli([
      "query",
      "--config",
      "config.json",
      "--dataset",
      "people=data:../outside.csv",
      "--sql",
      "SELECT * FROM people",
    ]);
    expect(query.code).toBe(1);
    expect(stderrJson(query)).toMatchObject({ code: "RAKE_PATH_ESCAPE" });
    expect(`${query.stdout}${query.stderr}`).not.toContain("TOP-SECRET");
  });

  it("queries staged files and separates rows from diagnostics", async () => {
    const basic = await cli([
      "query",
      "--config",
      "config.json",
      "--dataset",
      "people=data:people.csv",
      "--sql",
      "SELECT name, team FROM people ORDER BY name",
    ]);
    expect(basic.code).toBe(0);
    expect(parseJsonLines(basic.stdout)).toEqual([
      { name: "Ada", team: "platform" },
      { name: "Grace", team: "data" },
      { name: "Linus", team: "runtime" },
    ]);
    expect(basic.stderr).toContain("columns=name,team");
    expect(basic.stderr).toContain("rows 3");

    const fromFile = await cli([
      "query",
      "--config",
      "config.json",
      "--dataset",
      "people=data:people.csv",
      "--sql-file",
      "query.sql",
    ]);
    expect(fromFile.code).toBe(0);
    expect(parseJsonLines(fromFile.stdout)).toEqual([
      { team: "data", n: "1" },
      { team: "platform", n: "1" },
      { team: "runtime", n: "1" },
    ]);

    const bound = await cli([
      "query",
      "--config",
      "config.json",
      "--dataset",
      "people=data:people.csv",
      "--sql",
      "SELECT count(*) AS n FROM people WHERE team = ?",
      "--param",
      "data",
    ]);
    expect(bound.code).toBe(0);
    expect(stdoutJson(bound)).toEqual({ n: "1" });

    const joined = await cli([
      "query",
      "--config",
      "config.json",
      "--dataset",
      "people=data:people.csv",
      "--dataset",
      "orders=data:orders.jsonl:jsonl",
      "--sql",
      "SELECT p.name, sum(o.amount) AS total FROM people p JOIN orders o ON o.person_id = p.id GROUP BY p.name ORDER BY total DESC",
    ]);
    expect(joined.code).toBe(0);
    expect(parseJsonLines(joined.stdout)).toEqual([
      { name: "Grace", total: 20 },
      { name: "Ada", total: 15.5 },
    ]);

    const explained = await cli([
      "query",
      "--config",
      "config.json",
      "--dataset",
      "people=data:people.csv",
      "--sql",
      "SELECT count(*) AS n FROM people",
      "--explain",
    ]);
    expect(explained.code).toBe(0);
    expect(explained.stdout.length).toBeGreaterThan(0);
    expect(explained.stderr).toContain("engine=duckdb");

    const bounded = await cli([
      "query",
      "--config",
      "config.json",
      "--dataset",
      "people=data:people.csv",
      "--sql",
      "SELECT * FROM people",
      "--max-rows",
      "1",
    ]);
    expect(bounded.code).toBe(1);
    expect(stderrJson(bounded)).toMatchObject({ code: "RAKE_LIMIT_EXCEEDED" });
  });

  it("queries explicit direct local datasets and enforces direct roots", async () => {
    const dataDir = fixture.dataDir;
    const peoplePath = path.join(dataDir, "people.csv");

    const direct = await cli([
      "query",
      "--config",
      "config.json",
      "--direct-root",
      dataDir,
      "--direct-dataset",
      `people=data:${peoplePath}:csv`,
      "--sql",
      "SELECT name FROM people ORDER BY name",
    ]);
    expect(direct.code).toBe(0);
    expect(parseJsonLines(direct.stdout)).toEqual([
      { name: "Ada" },
      { name: "Grace" },
      { name: "Linus" },
    ]);
    expect(direct.stderr).toContain("strategy=direct-scan");
    expect(direct.stderr).toContain("rows 3");

    const explained = await cli([
      "query",
      "--config",
      "config.json",
      "--direct-root",
      dataDir,
      "--direct-dataset",
      `people=data:${peoplePath}`,
      "--sql",
      "SELECT name FROM people ORDER BY name",
      "--explain",
    ]);
    expect(explained.code).toBe(0);
    expect(explained.stdout.length).toBeGreaterThan(0);
    expect(explained.stderr).toContain("engine=duckdb");
    expect(explained.stderr).toContain("strategy=direct-scan");
    expect(explained.stderr).toContain("datasets=1");

    const mixed = await cli([
      "query",
      "--config",
      "config.json",
      "--direct-root",
      dataDir,
      "--direct-dataset",
      `people=data:${peoplePath}:csv`,
      "--dataset",
      "orders=data:orders.jsonl:jsonl",
      "--sql",
      "SELECT p.name, sum(o.amount) AS total FROM people p JOIN orders o ON o.person_id = p.id GROUP BY p.name ORDER BY total DESC",
    ]);
    expect(mixed.code).toBe(0);
    expect(parseJsonLines(mixed.stdout)).toEqual([
      { name: "Grace", total: 20 },
      { name: "Ada", total: 15.5 },
    ]);
    expect(mixed.stderr).toContain("strategy=staged-scan");
    expect(mixed.stderr).toContain("rows 2");

    const noRoot = await cli([
      "query",
      "--config",
      "config.json",
      "--direct-dataset",
      `people=data:${peoplePath}:csv`,
      "--sql",
      "SELECT * FROM people",
    ]);
    expect(noRoot.code).toBe(1);
    expect(stderrJson(noRoot)).toMatchObject({ code: "RAKE_INVALID_INPUT" });

    const outside = await cli([
      "query",
      "--config",
      "config.json",
      "--direct-root",
      dataDir,
      "--direct-dataset",
      `people=data:${path.join(fixture.dir, "outside.csv")}:csv`,
      "--sql",
      "SELECT * FROM people",
    ]);
    expect(outside.code).toBe(1);
    expect(stderrJson(outside)).toMatchObject({ code: "RAKE_QUERY_INVALID" });

    const missingRoot = await cli([
      "query",
      "--config",
      "config.json",
      "--direct-root",
      path.join(fixture.dir, "missing-root"),
      "--direct-dataset",
      `people=data:${peoplePath}:csv`,
      "--sql",
      "SELECT * FROM people",
    ]);
    expect(missingRoot.code).toBe(1);
    expect(stderrJson(missingRoot)).toMatchObject({ code: "RAKE_QUERY_INVALID" });
  });

  it("queries file dataset descriptors with parse options and direct paths", async () => {
    const headerless = await cli([
      "query",
      "--config",
      "config.json",
      "--file-dataset",
      "people=data:file-headerless.json",
      "--sql",
      "SELECT column0 AS name, column1 AS team FROM people ORDER BY name",
    ]);
    expect(headerless.code).toBe(0);
    expect(parseJsonLines(headerless.stdout)).toEqual([
      { name: "Ada", team: "platform" },
      { name: "Grace", team: "data" },
    ]);
    expect(headerless.stderr).toContain("strategy=staged-scan");
    expect(headerless.stderr).toContain("rows 2");

    const direct = await cli([
      "query",
      "--config",
      "config.json",
      "--direct-root",
      fixture.dataDir,
      "--file-dataset",
      "people=data:file-direct.json",
      "--sql",
      "SELECT column0 AS name, column1 AS team FROM people ORDER BY name",
    ]);
    expect(direct.code).toBe(0);
    expect(parseJsonLines(direct.stdout)).toEqual([
      { name: "Ada", team: "platform" },
      { name: "Grace", team: "data" },
    ]);
    expect(direct.stderr).toContain("strategy=direct-scan");

    const unknown = await cli([
      "query",
      "--config",
      "config.json",
      "--file-dataset",
      "people=data:file-unknown.json",
      "--sql",
      "SELECT * FROM people",
    ]);
    expect(unknown.code).toBe(1);
    expect(stderrJson(unknown)).toMatchObject({ code: "RAKE_QUERY_INVALID" });

    const missingPath = await cli([
      "query",
      "--config",
      "config.json",
      "--file-dataset",
      "people=data:file-missing-path.json",
      "--sql",
      "SELECT * FROM people",
    ]);
    expect(missingPath.code).toBe(1);
    expect(stderrJson(missingPath)).toMatchObject({ code: "RAKE_QUERY_INVALID" });

    const broken = await cli([
      "query",
      "--config",
      "config.json",
      "--file-dataset",
      "people=data:file-broken.json",
      "--sql",
      "SELECT * FROM people",
    ]);
    expect(broken.code).toBe(1);
    expect(stderrJson(broken)).toMatchObject({ code: "RAKE_INVALID_INPUT" });

    const missingRoot = await cli([
      "query",
      "--config",
      "config.json",
      "--file-dataset",
      "people=data:file-direct.json",
      "--sql",
      "SELECT * FROM people",
    ]);
    expect(missingRoot.code).toBe(1);
    expect(stderrJson(missingRoot)).toMatchObject({ code: "RAKE_INVALID_INPUT" });
  });

  it("queries explicit scan datasets and joins them with file datasets", async () => {
    const scanOnly = await cli([
      "query",
      "--config",
      "scan-config.json",
      "--scan-dataset",
      "orders=warehouse:scan.json",
      "--sql",
      "SELECT count(*) AS n FROM orders",
      "--plugin",
      "./scan-plugin.mjs",
    ]);
    expect(scanOnly.code).toBe(0);
    expect(stdoutJson(scanOnly)).toEqual({ n: "2" });
    expect(scanOnly.stderr).toContain("strategy=pushdown");
    expect(scanOnly.stderr).toContain("rows 1");

    const mixed = await cli([
      "query",
      "--config",
      "scan-config.json",
      "--dataset",
      "people=data:people.csv",
      "--scan-dataset",
      "orders=warehouse:scan.json",
      "--sql",
      "SELECT p.name, sum(o.amount) AS total FROM people p JOIN orders o ON o.person_id = p.id GROUP BY p.name ORDER BY total DESC",
      "--plugin",
      "./scan-plugin.mjs",
    ]);
    expect(mixed.code).toBe(0);
    expect(parseJsonLines(mixed.stdout)).toEqual([
      { name: "Grace", total: 20 },
      { name: "Ada", total: 10.5 },
    ]);
    expect(mixed.stderr).toContain("strategy=staged-scan");
    expect(mixed.stderr).toContain("rows 2");

    const explained = await cli([
      "query",
      "--config",
      "scan-config.json",
      "--scan-dataset",
      "orders=warehouse:scan.json",
      "--sql",
      "SELECT count(*) AS n FROM orders",
      "--explain",
      "--plugin",
      "./scan-plugin.mjs",
    ]);
    expect(explained.code).toBe(0);
    expect(explained.stdout.length).toBeGreaterThan(0);
    expect(explained.stderr).toContain("strategy=pushdown");
    expect(explained.stderr).toContain("datasets=1");

    const invalidDescriptor = await cli([
      "query",
      "--config",
      "scan-config.json",
      "--scan-dataset",
      "orders=warehouse:scan-invalid.json",
      "--sql",
      "SELECT * FROM orders",
      "--plugin",
      "./scan-plugin.mjs",
    ]);
    expect(invalidDescriptor.code).toBe(1);
    expect(stderrJson(invalidDescriptor)).toMatchObject({ code: "RAKE_QUERY_INVALID" });

    const brokenDescriptor = await cli([
      "query",
      "--config",
      "scan-config.json",
      "--scan-dataset",
      "orders=warehouse:scan-broken.json",
      "--sql",
      "SELECT * FROM orders",
      "--plugin",
      "./scan-plugin.mjs",
    ]);
    expect(brokenDescriptor.code).toBe(1);
    expect(stderrJson(brokenDescriptor)).toMatchObject({ code: "RAKE_INVALID_INPUT" });

    const unsupported = await cli([
      "query",
      "--config",
      "scan-config.json",
      "--scan-dataset",
      "orders=data:scan.json",
      "--sql",
      "SELECT * FROM orders",
      "--plugin",
      "./scan-plugin.mjs",
    ]);
    expect(unsupported.code).toBe(1);
    expect(stderrJson(unsupported)).toMatchObject({
      code: "RAKE_OPERATION_UNSUPPORTED",
      context: { operation: "scan" },
    });
  });

  it("loads an explicit connector plugin from the command line", async () => {
    const validated = await cli([
      "config",
      "validate",
      "--config",
      "plugin.json",
      "--plugin",
      "./plugin.mjs",
    ]);
    expect(validated.code).toBe(0);
    expect(validated.stdout).toContain("plugin-test");

    const listed = await cli(["connectors", "list", "--plugin", "./plugin.mjs", "--json"]);
    expect(listed.code).toBe(0);
    expect(
      (stdoutJson(listed) as { connectors: { id: string }[] }).connectors.map((entry) => entry.id),
    ).toContain("plugin-test");

    const ran = await cli([
      "run",
      "--config",
      "plugin.json",
      "--source",
      "p",
      "--operation",
      "ping",
      "--plugin",
      "./plugin.mjs",
    ]);
    expect(ran.code).toBe(0);
    expect(stdoutJson(ran)).toBe("pong");

    const unloaded = await cli(["config", "validate", "--config", "plugin.json"]);
    expect(unloaded.code).toBe(1);
    expect(stderrJson(unloaded)).toMatchObject({ code: "RAKE_CONNECTOR_NOT_FOUND" });
  });

  it("reports usage and input errors with stable exit codes", async () => {
    const unknownCommand = await cli(["nope"]);
    expect(unknownCommand.code).toBe(2);
    expect(stderrJson(unknownCommand)).toMatchObject({ code: "CLI_USAGE_ERROR" });

    const unknownOption = await cli(["connectors", "list", "--unknown"]);
    expect(unknownOption.code).toBe(2);

    const unknownSubcommand = await cli(["connectors", "nope"]);
    expect(unknownSubcommand.code).toBe(2);

    const missingConfig = await cli(["query", "--dataset", "people=data:people.csv"]);
    expect(missingConfig.code).toBe(2);

    const missingOperation = await cli(["run", "--config", "config.json", "--source", "data"]);
    expect(missingOperation.code).toBe(2);

    const malformedInput = await cli([
      "run",
      "--config",
      "config.json",
      "--source",
      "data",
      "--operation",
      "list",
      "--input",
      "not-json",
    ]);
    expect(malformedInput.code).toBe(1);
    expect(stderrJson(malformedInput)).toMatchObject({ code: "RAKE_INVALID_INPUT" });

    const bothInputs = await cli([
      "run",
      "--config",
      "config.json",
      "--source",
      "data",
      "--operation",
      "list",
      "--input",
      "{}",
      "--input-file",
      "input.json",
    ]);
    expect(bothInputs.code).toBe(1);
    expect(stderrJson(bothInputs)).toMatchObject({ code: "RAKE_INVALID_INPUT" });

    const oversized = await cli([
      "run",
      "--config",
      "config.json",
      "--source",
      "data",
      "--operation",
      "list",
      "--input-file",
      "too-big.json",
    ]);
    expect(oversized.code).toBe(1);
    expect(stderrJson(oversized)).toMatchObject({ code: "RAKE_LIMIT_EXCEEDED" });

    const badDataset = await cli([
      "query",
      "--config",
      "config.json",
      "--dataset",
      "broken",
      "--sql",
      "SELECT 1",
    ]);
    expect(badDataset.code).toBe(1);
    expect(stderrJson(badDataset)).toMatchObject({ code: "RAKE_INVALID_INPUT" });

    const noSql = await cli([
      "query",
      "--config",
      "config.json",
      "--dataset",
      "people=data:people.csv",
    ]);
    expect(noSql.code).toBe(1);
    expect(stderrJson(noSql)).toMatchObject({ code: "RAKE_INVALID_INPUT" });

    const bothSql = await cli([
      "query",
      "--config",
      "config.json",
      "--dataset",
      "people=data:people.csv",
      "--sql",
      "SELECT 1",
      "--sql-file",
      "query.sql",
    ]);
    expect(bothSql.code).toBe(1);
    expect(stderrJson(bothSql)).toMatchObject({ code: "RAKE_INVALID_INPUT" });

    const badCsv = await cli([
      "query",
      "--config",
      "config.json",
      "--dataset",
      "broken=data:broken.csv",
      "--sql",
      "SELECT * FROM broken",
    ]);
    expect(badCsv.code).toBe(1);
    const badCsvPayload = stderrJson(badCsv) as { context?: { detail?: unknown } };
    expect(stderrJson(badCsv)).toMatchObject({
      code: "RAKE_QUERY_FAILED",
      message: 'Failed to register dataset "broken"',
      context: { dataset: "broken", format: "csv" },
    });
    const badCsvDetail = String(badCsvPayload.context?.detail);
    expect(badCsvDetail).toContain("Invalid Input Error");
    expect(badCsvDetail).not.toContain(tempDir);
    expect(badCsvDetail).not.toContain("\n");
    expect(badCsvDetail.length).toBeLessThanOrEqual(300);

    const malformedSql = await cli([
      "query",
      "--config",
      "config.json",
      "--dataset",
      "people=data:people.csv",
      "--sql",
      "SELECT FROM WHERE",
    ]);
    expect(malformedSql.code).toBe(1);
    const malformedSqlPayload = stderrJson(malformedSql) as {
      context?: { detail?: unknown };
    };
    expect(stderrJson(malformedSql)).toMatchObject({
      code: "RAKE_QUERY_INVALID",
      message: "SQL could not be parsed or planned",
    });
    const malformedSqlDetail = String(malformedSqlPayload.context?.detail);
    expect(malformedSqlDetail).toContain("Parser Error");
    expect(malformedSqlDetail).not.toContain("\n");
    expect(malformedSqlDetail).not.toContain("duckdb-engine");

    const deniedPath = path.join(tempDir, "data", "people.csv").replaceAll("'", "''");
    const denied = await cli([
      "query",
      "--config",
      "config.json",
      "--dataset",
      "people=data:people.csv",
      "--sql",
      `SELECT * FROM read_csv_auto('${deniedPath.replaceAll("\\", "/")}')`,
    ]);
    expect(denied.code).toBe(1);
    const deniedPayload = stderrJson(denied) as { context?: { detail?: unknown } };
    expect(stderrJson(denied)).toMatchObject({
      code: "RAKE_QUERY_FAILED",
      message: "DuckDB could not access a file required by this query",
    });
    const deniedDetail = String(deniedPayload.context?.detail);
    expect(deniedDetail).toContain("Permission Error");
    expect(deniedDetail).not.toContain(tempDir.replaceAll("\\", "/"));
    expect(deniedDetail).not.toContain(tempDir);
    expect(deniedDetail).not.toContain("\n");
  });

  it("fails closed when a configured secret is unavailable", async () => {
    const result = await cli(
      ["sources", "health", "--config", "secret.json", "--source", "db", "--json"],
      undefined,
    );
    expect(result.code).toBe(1);
    expect(stderrJson(result)).toMatchObject({
      code: "RAKE_CONNECTION_FAILED",
      context: { source: "db", connector: "postgres", causeCode: "RAKE_CONFIG_INVALID" },
    });
    expect(result.stderr).not.toContain("RAKE_E2E_UNSET_SECRET");
    expect(result.stdout).not.toContain("RAKE_E2E_UNSET_SECRET");
  });
});
