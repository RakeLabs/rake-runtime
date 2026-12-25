import { mkdir, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runCli } from "../src/cli.js";
import { createRecordingIo, makeTempDir, type RecordingIo } from "./helpers.js";

interface Fixture {
  readonly dir: string;
  readonly dataDir: string;
  readonly configPath: string;
  readonly outsidePath: string;
}

let temp: { dir: string; cleanup: () => Promise<void> };
let fixture: Fixture;

async function run(argv: readonly string[], stdin = ""): Promise<RecordingIo & { code: number }> {
  const io = createRecordingIo({ cwd: fixture.dir, stdin });
  const code = await runCli(argv, { io, handleSigint: false });
  return Object.assign(io, { code });
}

function configArg(): string {
  return path.relative(fixture.dir, fixture.configPath) || "config.json";
}

function stdoutJson(io: RecordingIo): unknown {
  return JSON.parse(io.stdoutLines.join("\n")) as unknown;
}

async function withIsolatedTmp<T>(fn: (tmpRoot: string) => Promise<T>): Promise<T> {
  const tmpRoot = path.join(fixture.dir, `tmp-${Math.random().toString(36).slice(2)}`);
  await mkdir(tmpRoot, { recursive: true });
  const keys = ["TMPDIR", "TEMP", "TMP"] as const;
  const saved = keys.map((key) => process.env[key]);
  for (const key of keys) {
    process.env[key] = tmpRoot;
  }
  try {
    return await fn(tmpRoot);
  } finally {
    keys.forEach((key, index) => {
      const value = saved[index];
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    });
  }
}

beforeAll(async () => {
  temp = await makeTempDir();
  const dataDir = path.join(temp.dir, "data");
  await mkdir(dataDir, { recursive: true });
  await writeFile(
    path.join(dataDir, "people.csv"),
    "name,team\nAda,platform\nGrace,data\n",
    "utf8",
  );
  await writeFile(path.join(dataDir, "headerless.csv"), "Ada;platform\nGrace;data\n", "utf8");
  await writeFile(path.join(dataDir, "broken.csv"), 'id,name\n1,"unterminated\n', "utf8");
  await writeFile(path.join(dataDir, "broken.json"), "{not json", "utf8");
  await writeFile(
    path.join(dataDir, "records.json"),
    '[{"id":1,"name":"Ada"},{"id":2,"name":"Grace"}]',
    "utf8",
  );
  await writeFile(path.join(dataDir, "large.txt"), "x".repeat(200_000), "utf8");
  const outsidePath = path.join(temp.dir, "outside.csv");
  await writeFile(outsidePath, "name,team\nMallory,outside\n", "utf8");
  await writeFile(path.join(temp.dir, "input.json"), JSON.stringify({ path: "." }), "utf8");
  const headerlessPath = path.join(dataDir, "headerless.csv");
  await writeFile(
    path.join(temp.dir, "file-headerless.json"),
    JSON.stringify({
      path: "headerless.csv",
      format: "csv",
      csv: { delimiter: ";", header: false },
    }),
    "utf8",
  );
  await writeFile(
    path.join(temp.dir, "file-records.json"),
    JSON.stringify({
      path: "records.json",
      format: "json",
      json: { format: "array" },
    }),
    "utf8",
  );
  await writeFile(
    path.join(temp.dir, "file-direct.json"),
    JSON.stringify({
      path: headerlessPath,
      format: "csv",
      directPath: headerlessPath,
      csv: { delimiter: ";", header: false },
    }),
    "utf8",
  );
  await writeFile(
    path.join(temp.dir, "file-relative-direct.json"),
    JSON.stringify({ path: "people.csv", format: "csv", directPath: "people.csv" }),
    "utf8",
  );
  await writeFile(
    path.join(temp.dir, "file-maxbytes.json"),
    JSON.stringify({ path: "people.csv", format: "csv", maxBytes: 4 }),
    "utf8",
  );
  await writeFile(
    path.join(temp.dir, "file-unknown.json"),
    JSON.stringify({ path: "people.csv", delimiter: ";" }),
    "utf8",
  );
  await writeFile(
    path.join(temp.dir, "file-missing-path.json"),
    JSON.stringify({ format: "csv" }),
    "utf8",
  );
  await writeFile(
    path.join(temp.dir, "file-bad-format.json"),
    JSON.stringify({ path: "people.csv", format: "parquet" }),
    "utf8",
  );
  await writeFile(
    path.join(temp.dir, "file-bad-csv.json"),
    JSON.stringify({
      path: "headerless.csv",
      format: "csv",
      csv: { delimiter: ";", unknown: true },
    }),
    "utf8",
  );
  await writeFile(
    path.join(temp.dir, "file-null-csv.json"),
    JSON.stringify({ path: "headerless.csv", format: "csv", csv: null }),
    "utf8",
  );
  await writeFile(
    path.join(temp.dir, "file-csv-for-json.json"),
    JSON.stringify({
      path: "records.json",
      format: "json",
      csv: { delimiter: ";" },
    }),
    "utf8",
  );
  await writeFile(path.join(temp.dir, "file-array.json"), JSON.stringify([1, 2]), "utf8");
  await writeFile(path.join(temp.dir, "file-broken.json"), "{not json", "utf8");

  const configPath = path.join(temp.dir, "config.json");
  await writeFile(
    configPath,
    JSON.stringify({
      connectors: ["filesystem"],
      sources: {
        data: { connector: "filesystem", config: { root: dataDir } },
        hidden: {
          connector: "filesystem",
          config: { root: dataDir, includeHidden: true },
        },
      },
    }),
    "utf8",
  );

  await writeFile(
    path.join(temp.dir, "scan-plugin.mjs"),
    `const rows = [
  { id: 1, name: "Ada", team: "platform", amount: 10.5 },
  { id: 2, name: "Grace", team: "data", amount: 20 },
  { id: 3, name: "Linus", team: "runtime", amount: 5 },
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
        const columns = input.columns ?? ["id", "name", "team", "amount"];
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
    path.join(temp.dir, "scan-config.json"),
    JSON.stringify({
      connectors: ["scan-test"],
      sources: { warehouse: { connector: "scan-test", config: {} } },
    }),
    "utf8",
  );
  await writeFile(
    path.join(temp.dir, "scan-mixed-config.json"),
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
    path.join(temp.dir, "scan-orders.json"),
    JSON.stringify({
      table: "accounts",
      columns: ["name", "amount"],
      where: [{ column: "amount", op: ">=", value: 6 }],
      maxRows: 10,
    }),
    "utf8",
  );
  await writeFile(
    path.join(temp.dir, "scan-invalid.json"),
    JSON.stringify({ table: "accounts", unexpected: true }),
    "utf8",
  );
  await writeFile(path.join(temp.dir, "scan-array.json"), JSON.stringify([1, 2]), "utf8");
  await writeFile(path.join(temp.dir, "scan-broken.json"), "{not json", "utf8");
  await writeFile(
    path.join(temp.dir, "slow-scan-plugin.mjs"),
    `export const connector = {
  manifest: {
    id: "slow-scan-test",
    name: "Slow Scan Test",
    version: "1.0.0",
    apiVersion: "1.0.0",
    family: "database",
    capabilities: ["dataset.scan"],
    configSchema: { type: "object" },
    operations: [
      {
        name: "scan",
        description: "Yields rows slowly until cancelled",
        streaming: true,
        requiredCapabilities: ["dataset.scan"],
      },
    ],
  },
  validateConfig(input) {
    if (typeof input !== "object" || input === null) {
      throw new Error("slow scan config must be an object");
    }
    return input;
  },
  async create() {
    return {
      connect: async () => {},
      execute: async () => {
        throw new Error("execute is not supported");
      },
      stream(operation, input, context) {
        if (operation !== "scan") {
          throw new Error("unexpected operation " + operation);
        }
        return (async function* () {
          for (let index = 0; index < 1000; index += 1) {
            if (context.signal.aborted) {
              throw new Error("slow scan aborted");
            }
            await new Promise((resolve, reject) => {
              const timer = setTimeout(() => {
                context.signal.removeEventListener("abort", onAbort);
                resolve();
              }, 25);
              const onAbort = () => {
                clearTimeout(timer);
                reject(new Error("slow scan aborted"));
              };
              context.signal.addEventListener("abort", onAbort, { once: true });
            });
            yield { id: index, name: "slow" };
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
    path.join(temp.dir, "slow-scan-config.json"),
    JSON.stringify({
      connectors: ["slow-scan-test"],
      sources: { slower: { connector: "slow-scan-test", config: {} } },
    }),
    "utf8",
  );
  await writeFile(
    path.join(temp.dir, "delayed-plugin.mjs"),
    `await new Promise((resolve) => setTimeout(resolve, 150));
export const connector = {
  manifest: {
    id: "delayed-test",
    name: "Delayed Test",
    version: "1.0.0",
    apiVersion: "1.0.0",
    family: "custom",
    capabilities: ["storage.read"],
    configSchema: { type: "object" },
    operations: [
      { name: "ping", description: "Ping", streaming: false, requiredCapabilities: [] },
    ],
  },
  validateConfig(input) {
    return input;
  },
  async create() {
    return {
      connect: async () => {},
      execute: async () => ({}),
      healthCheck: async () => ({ status: "healthy" }),
      close: async () => {},
    };
  },
};
`,
    "utf8",
  );

  fixture = { dir: temp.dir, dataDir, configPath, outsidePath };
});

afterAll(async () => {
  await temp.cleanup();
});

describe("runCli basics", () => {
  it("prints help with no arguments", async () => {
    const io = await run([]);
    expect(io.code).toBe(0);
    expect(io.stdoutLines.join("\n")).toContain("Rake Runtime CLI");
  });

  it("prints the version", async () => {
    const io = await run(["--version"]);
    expect(io.code).toBe(0);
    expect(io.stdoutLines).toEqual(["0.0.0"]);
  });

  it("returns exit code 2 for usage errors", async () => {
    const io = await run(["nope"]);
    expect(io.code).toBe(2);
    expect(JSON.parse(io.stderrLines[0] ?? "")).toMatchObject({ code: "CLI_USAGE_ERROR" });
  });

  it("rejects unknown options", async () => {
    const io = await run(["connectors", "list", "--unknown"]);
    expect(io.code).toBe(2);
  });
});

describe("connectors command", () => {
  it("lists allow-listed connectors as JSON", async () => {
    const io = await run(["connectors", "list", "--json"]);
    expect(io.code).toBe(0);
    const payload = stdoutJson(io) as { connectors: { id: string }[] };
    expect(payload.connectors.map((connector) => connector.id)).toEqual([
      "filesystem",
      "postgres",
      "rest",
      "sftp",
    ]);
  });

  it("inspects one connector including its config schema", async () => {
    const io = await run(["connectors", "inspect", "--id", "filesystem", "--json"]);
    expect(io.code).toBe(0);
    const payload = stdoutJson(io) as {
      connector: { capabilities: string[]; configSchema: unknown };
    };
    expect(payload.connector.capabilities).toContain("storage.read");
    expect(payload.connector.configSchema).toBeTypeOf("object");
  });

  it("fails with RAKE_CONNECTOR_NOT_FOUND for an unknown id", async () => {
    const io = await run(["connectors", "inspect", "--id", "nope"]);
    expect(io.code).toBe(1);
    expect(JSON.parse(io.stderrLines[0] ?? "")).toMatchObject({
      code: "RAKE_CONNECTOR_NOT_FOUND",
    });
  });
});

describe("config command", () => {
  it("validates a configuration file", async () => {
    const io = await run(["config", "validate", "--config", configArg()]);
    expect(io.code).toBe(0);
    expect(io.stdoutLines[0]).toBe("Configuration OK");
    expect(io.stdoutLines.join("\n")).toContain("data (filesystem)");
  });

  it("reports invalid configuration with a Rake error code", async () => {
    await writeFile(path.join(fixture.dir, "bad.json"), JSON.stringify({ nope: true }), "utf8");
    const io = await run(["config", "validate", "--config", "bad.json"]);
    expect(io.code).toBe(1);
    expect(JSON.parse(io.stderrLines[0] ?? "")).toMatchObject({ code: "RAKE_CONFIG_INVALID" });
  });
});

describe("sources command", () => {
  it("lists sources and their capabilities", async () => {
    const io = await run(["sources", "list", "--config", configArg(), "--json"]);
    expect(io.code).toBe(0);
    const payload = stdoutJson(io) as { sources: { name: string; capabilities: string[] }[] };
    expect(payload.sources.map((source) => source.name)).toEqual(["data", "hidden"]);
    expect(payload.sources[0]?.capabilities).toContain("storage.list");
  });

  it("health-checks a source", async () => {
    const io = await run([
      "sources",
      "health",
      "--config",
      configArg(),
      "--source",
      "data",
      "--json",
    ]);
    expect(io.code).toBe(0);
    expect(stdoutJson(io)).toMatchObject({
      healthy: true,
      sources: [{ name: "data", status: "healthy" }],
    });
  });
});

describe("run command", () => {
  it("executes a non-streaming operation with inline JSON", async () => {
    const io = await run([
      "run",
      "--config",
      configArg(),
      "--source",
      "data",
      "--operation",
      "list",
      "--input",
      JSON.stringify({ path: "." }),
    ]);
    expect(io.code).toBe(0);
    expect(stdoutJson(io)).toMatchObject({ path: ".", entries: expect.any(Array) });
  });

  it("reads JSON from a file", async () => {
    const io = await run([
      "run",
      "--config",
      configArg(),
      "--source",
      "data",
      "--operation",
      "list",
      "--input-file",
      "input.json",
    ]);
    expect(io.code).toBe(0);
    const payload = stdoutJson(io) as { entries: { name: string }[] };
    expect(payload.entries.map((entry) => entry.name)).toContain("people.csv");
  });

  it("reads JSON from stdin", async () => {
    const io = await run(
      ["run", "--config", configArg(), "--source", "data", "--operation", "list", "--input", "-"],
      JSON.stringify({ path: "." }),
    );
    expect(io.code).toBe(0);
  });

  it("streams bytes as JSON lines", async () => {
    const io = await run([
      "run",
      "--config",
      configArg(),
      "--source",
      "data",
      "--operation",
      "read",
      "--input",
      JSON.stringify({ path: "people.csv" }),
      "--stream",
    ]);
    expect(io.code).toBe(0);
    expect(io.stdoutLines.length).toBeGreaterThan(0);
    expect(JSON.parse(io.stdoutLines[0] ?? "")).toMatchObject({ type: "bytes" });
    expect(io.stderrLines).toEqual(["streamed 1 item(s)"]);
  });

  it("bounds streamed items", async () => {
    const io = await run([
      "run",
      "--config",
      configArg(),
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
    expect(io.code).toBe(1);
    expect(JSON.parse(io.stderrLines[0] ?? "")).toMatchObject({ code: "RAKE_LIMIT_EXCEEDED" });
  });

  it("fails when streaming a non-streaming operation", async () => {
    const io = await run([
      "run",
      "--config",
      configArg(),
      "--source",
      "data",
      "--operation",
      "list",
      "--stream",
    ]);
    expect(io.code).toBe(1);
    expect(JSON.parse(io.stderrLines[0] ?? "")).toMatchObject({
      code: "RAKE_OPERATION_UNSUPPORTED",
    });
  });

  it("rejects both --input and --input-file", async () => {
    const io = await run([
      "run",
      "--config",
      configArg(),
      "--source",
      "data",
      "--operation",
      "list",
      "--input",
      "{}",
      "--input-file",
      "input.json",
    ]);
    expect(io.code).toBe(1);
    expect(JSON.parse(io.stderrLines[0] ?? "")).toMatchObject({ code: "RAKE_INVALID_INPUT" });
  });
});

describe("query command", () => {
  it("runs SQL over a staged file and streams rows as JSON lines", async () => {
    const io = await run([
      "query",
      "--config",
      configArg(),
      "--dataset",
      "people=data:people.csv:csv",
      "--sql",
      "SELECT name FROM people ORDER BY name",
    ]);
    expect(io.code).toBe(0);
    expect(io.stdoutLines.map((line) => JSON.parse(line))).toEqual([
      { name: "Ada" },
      { name: "Grace" },
    ]);
    expect(io.stderrLines.join("\n")).toContain("rows 2");
  });

  it("binds query parameters", async () => {
    const io = await run([
      "query",
      "--config",
      configArg(),
      "--dataset",
      "people=data:people.csv",
      "--sql",
      "SELECT count(*) AS n FROM people WHERE team = ?",
      "--param",
      "data",
    ]);
    expect(io.code).toBe(0);
    expect(stdoutJson(io)).toEqual({ n: "1" });
  });

  it("explains a query without returning rows", async () => {
    const io = await run([
      "query",
      "--config",
      configArg(),
      "--dataset",
      "people=data:people.csv",
      "--sql",
      "SELECT * FROM people",
      "--explain",
    ]);
    expect(io.code).toBe(0);
    expect(io.stdoutLines.join("\n").length).toBeGreaterThan(0);
    expect(io.stderrLines.join("\n")).toContain("engine=duckdb");
  });

  it("rejects an invalid dataset spec", async () => {
    const io = await run([
      "query",
      "--config",
      configArg(),
      "--dataset",
      "broken",
      "--sql",
      "SELECT 1",
    ]);
    expect(io.code).toBe(1);
    expect(JSON.parse(io.stderrLines[0] ?? "")).toMatchObject({ code: "RAKE_INVALID_INPUT" });
  });

  it("requires exactly one SQL source", async () => {
    const io = await run(["query", "--config", configArg(), "--dataset", "people=data:people.csv"]);
    expect(io.code).toBe(1);
    expect(JSON.parse(io.stderrLines[0] ?? "")).toMatchObject({ code: "RAKE_INVALID_INPUT" });
  });

  it("queries explicit direct local datasets and reports direct-scan", async () => {
    const peoplePath = path.join(fixture.dataDir, "people.csv");
    const io = await run([
      "query",
      "--config",
      configArg(),
      "--direct-root",
      fixture.dataDir,
      "--direct-dataset",
      `people=data:${peoplePath}:csv`,
      "--sql",
      "SELECT name FROM people ORDER BY name",
    ]);
    expect(io.code).toBe(0);
    expect(io.stdoutLines.map((line) => JSON.parse(line))).toEqual([
      { name: "Ada" },
      { name: "Grace" },
    ]);
    expect(io.stderrLines.join("\n")).toContain("strategy=direct-scan");
    expect(io.stderrLines.join("\n")).toContain("rows 2");

    const explained = await run([
      "query",
      "--config",
      configArg(),
      "--direct-root",
      fixture.dataDir,
      "--direct-dataset",
      `people=data:${peoplePath}`,
      "--sql",
      "SELECT name FROM people ORDER BY name",
      "--explain",
    ]);
    expect(explained.code).toBe(0);
    expect(explained.stdoutLines.join("\n").length).toBeGreaterThan(0);
    expect(explained.stderrLines.join("\n")).toContain("engine=duckdb");
    expect(explained.stderrLines.join("\n")).toContain("strategy=direct-scan");
    expect(explained.stderrLines.join("\n")).toContain("datasets=1");
  });

  it("joins direct datasets with staged and scanned datasets", async () => {
    const peoplePath = path.join(fixture.dataDir, "people.csv");
    const staged = await run([
      "query",
      "--config",
      configArg(),
      "--direct-root",
      fixture.dataDir,
      "--direct-dataset",
      `people=data:${peoplePath}:csv`,
      "--dataset",
      "people_copy=data:people.csv:csv",
      "--sql",
      "SELECT p.name FROM people p JOIN people_copy c ON c.name = p.name ORDER BY p.name",
    ]);
    expect(staged.code).toBe(0);
    expect(staged.stdoutLines.map((line) => JSON.parse(line))).toEqual([
      { name: "Ada" },
      { name: "Grace" },
    ]);
    expect(staged.stderrLines.join("\n")).toContain("strategy=staged-scan");
    expect(staged.stderrLines.join("\n")).toContain("rows 2");

    const scanned = await run([
      "query",
      "--config",
      "scan-mixed-config.json",
      "--direct-root",
      fixture.dataDir,
      "--direct-dataset",
      `people=data:${peoplePath}:csv`,
      "--scan-dataset",
      "accounts=warehouse:scan-orders.json",
      "--sql",
      "SELECT p.team, a.name FROM accounts a JOIN people p ON p.name = a.name ORDER BY a.name",
      "--plugin",
      "./scan-plugin.mjs",
    ]);
    expect(scanned.code).toBe(0);
    expect(scanned.stdoutLines.map((line) => JSON.parse(line))).toEqual([
      { team: "platform", name: "Ada" },
      { team: "data", name: "Grace" },
    ]);
    expect(scanned.stderrLines.join("\n")).toContain("strategy=staged-scan");
    expect(scanned.stderrLines.join("\n")).toContain("rows 2");
  });

  it("validates direct dataset flags and containment", async () => {
    const peoplePath = path.join(fixture.dataDir, "people.csv");
    const directArgs = (pathArg: string): string[] => [
      "query",
      "--config",
      configArg(),
      "--direct-dataset",
      `people=data:${pathArg}:csv`,
      "--sql",
      "SELECT * FROM people",
    ];

    const noRoot = await run(directArgs(peoplePath));
    expect(noRoot.code).toBe(1);
    expect(JSON.parse(noRoot.stderrLines[0] ?? "")).toMatchObject({ code: "RAKE_INVALID_INPUT" });

    const unusedRoot = await run([
      "query",
      "--config",
      configArg(),
      "--direct-root",
      fixture.dataDir,
      "--dataset",
      "people=data:people.csv",
      "--sql",
      "SELECT * FROM people",
    ]);
    expect(unusedRoot.code).toBe(1);
    expect(JSON.parse(unusedRoot.stderrLines[0] ?? "")).toMatchObject({
      code: "RAKE_INVALID_INPUT",
    });

    for (const raw of ["broken", "people=data", "people=data:"]) {
      const invalidSpec = await run([
        "query",
        "--config",
        configArg(),
        "--direct-root",
        fixture.dataDir,
        "--direct-dataset",
        raw,
        "--sql",
        "SELECT 1",
      ]);
      expect(invalidSpec.code).toBe(1);
      expect(JSON.parse(invalidSpec.stderrLines[0] ?? "")).toMatchObject({
        code: "RAKE_INVALID_INPUT",
      });
    }

    const relativeFile = await run([
      "query",
      "--config",
      configArg(),
      "--direct-root",
      fixture.dataDir,
      "--direct-dataset",
      "people=data:people.csv",
      "--sql",
      "SELECT * FROM people",
    ]);
    expect(relativeFile.code).toBe(1);
    expect(JSON.parse(relativeFile.stderrLines[0] ?? "")).toMatchObject({
      code: "RAKE_INVALID_INPUT",
    });

    const relativeRoot = await run([
      "query",
      "--config",
      configArg(),
      "--direct-root",
      "data",
      "--direct-dataset",
      `people=data:${peoplePath}:csv`,
      "--sql",
      "SELECT * FROM people",
    ]);
    expect(relativeRoot.code).toBe(1);
    expect(JSON.parse(relativeRoot.stderrLines[0] ?? "")).toMatchObject({
      code: "RAKE_INVALID_INPUT",
    });

    const outsideRoot = await run([
      "query",
      "--config",
      configArg(),
      "--direct-root",
      fixture.dataDir,
      "--direct-dataset",
      `people=data:${fixture.outsidePath}:csv`,
      "--sql",
      "SELECT * FROM people",
    ]);
    expect(outsideRoot.code).toBe(1);
    expect(JSON.parse(outsideRoot.stderrLines[0] ?? "")).toMatchObject({
      code: "RAKE_QUERY_INVALID",
    });

    for (const pathArg of [path.join(fixture.dataDir, "missing.csv"), fixture.dataDir]) {
      const invalidTarget = await run([
        "query",
        "--config",
        configArg(),
        "--direct-root",
        fixture.dataDir,
        "--direct-dataset",
        `people=data:${pathArg}`,
        "--sql",
        "SELECT * FROM people",
      ]);
      expect(invalidTarget.code).toBe(1);
      expect(JSON.parse(invalidTarget.stderrLines[0] ?? "")).toMatchObject({
        code: "RAKE_QUERY_INVALID",
      });
    }

    const missingRoot = await run([
      "query",
      "--config",
      configArg(),
      "--direct-root",
      path.join(fixture.dir, "missing-root"),
      "--direct-dataset",
      `people=data:${peoplePath}:csv`,
      "--sql",
      "SELECT * FROM people",
    ]);
    expect(missingRoot.code).toBe(1);
    expect(JSON.parse(missingRoot.stderrLines[0] ?? "")).toMatchObject({
      code: "RAKE_QUERY_INVALID",
    });

    const duplicate = await run([
      "query",
      "--config",
      configArg(),
      "--direct-root",
      fixture.dataDir,
      "--direct-dataset",
      `people=data:${peoplePath}:csv`,
      "--dataset",
      "people=data:people.csv",
      "--sql",
      "SELECT 1",
    ]);
    expect(duplicate.code).toBe(1);
    expect(JSON.parse(duplicate.stderrLines[0] ?? "")).toMatchObject({
      code: "RAKE_QUERY_INVALID",
    });
  });

  it("queries explicit file dataset descriptors with parse options", async () => {
    const headerless = await run([
      "query",
      "--config",
      configArg(),
      "--file-dataset",
      "people=data:file-headerless.json",
      "--sql",
      "SELECT column0 AS name, column1 AS team FROM people ORDER BY name",
    ]);
    expect(headerless.code).toBe(0);
    expect(headerless.stdoutLines.map((line) => JSON.parse(line))).toEqual([
      { name: "Ada", team: "platform" },
      { name: "Grace", team: "data" },
    ]);
    expect(headerless.stderrLines.join("\n")).toContain("strategy=staged-scan");

    const records = await run([
      "query",
      "--config",
      configArg(),
      "--file-dataset",
      "events=data:file-records.json",
      "--sql",
      "SELECT name FROM events ORDER BY name",
    ]);
    expect(records.code).toBe(0);
    expect(records.stdoutLines.map((line) => JSON.parse(line))).toEqual([
      { name: "Ada" },
      { name: "Grace" },
    ]);

    const limited = await run([
      "query",
      "--config",
      configArg(),
      "--file-dataset",
      "people=data:file-maxbytes.json",
      "--sql",
      "SELECT * FROM people",
    ]);
    expect(limited.code).toBe(1);
    expect(JSON.parse(limited.stderrLines[0] ?? "")).toMatchObject({
      code: "RAKE_LIMIT_EXCEEDED",
    });
  });

  it("queries a direct file dataset declared by descriptor", async () => {
    const direct = await run([
      "query",
      "--config",
      configArg(),
      "--direct-root",
      fixture.dataDir,
      "--file-dataset",
      "people=data:file-direct.json",
      "--sql",
      "SELECT column0 AS name, column1 AS team FROM people ORDER BY name",
    ]);
    expect(direct.code).toBe(0);
    expect(direct.stdoutLines.map((line) => JSON.parse(line))).toEqual([
      { name: "Ada", team: "platform" },
      { name: "Grace", team: "data" },
    ]);
    expect(direct.stderrLines.join("\n")).toContain("strategy=direct-scan");

    const noRoot = await run([
      "query",
      "--config",
      configArg(),
      "--file-dataset",
      "people=data:file-direct.json",
      "--sql",
      "SELECT * FROM people",
    ]);
    expect(noRoot.code).toBe(1);
    expect(JSON.parse(noRoot.stderrLines[0] ?? "")).toMatchObject({
      code: "RAKE_INVALID_INPUT",
    });

    const unusedRoot = await run([
      "query",
      "--config",
      configArg(),
      "--direct-root",
      fixture.dataDir,
      "--file-dataset",
      "people=data:file-headerless.json",
      "--sql",
      "SELECT * FROM people",
    ]);
    expect(unusedRoot.code).toBe(1);
    expect(JSON.parse(unusedRoot.stderrLines[0] ?? "")).toMatchObject({
      code: "RAKE_INVALID_INPUT",
    });

    const relativeDirect = await run([
      "query",
      "--config",
      configArg(),
      "--direct-root",
      fixture.dataDir,
      "--file-dataset",
      "people=data:file-relative-direct.json",
      "--sql",
      "SELECT * FROM people",
    ]);
    expect(relativeDirect.code).toBe(1);
    expect(JSON.parse(relativeDirect.stderrLines[0] ?? "")).toMatchObject({
      code: "RAKE_QUERY_INVALID",
    });

    const duplicate = await run([
      "query",
      "--config",
      configArg(),
      "--file-dataset",
      "people=data:file-headerless.json",
      "--dataset",
      "people=data:people.csv",
      "--sql",
      "SELECT 1",
    ]);
    expect(duplicate.code).toBe(1);
    expect(JSON.parse(duplicate.stderrLines[0] ?? "")).toMatchObject({
      code: "RAKE_QUERY_INVALID",
    });
  });

  it("validates file dataset descriptors", async () => {
    for (const raw of ["broken", "people=data", "people=data:"]) {
      const io = await run([
        "query",
        "--config",
        configArg(),
        "--file-dataset",
        raw,
        "--sql",
        "SELECT 1",
      ]);
      expect(io.code).toBe(1);
      expect(JSON.parse(io.stderrLines[0] ?? "")).toMatchObject({
        code: "RAKE_INVALID_INPUT",
      });
    }

    const broken = await run([
      "query",
      "--config",
      configArg(),
      "--file-dataset",
      "people=data:file-broken.json",
      "--sql",
      "SELECT * FROM people",
    ]);
    expect(broken.code).toBe(1);
    expect(JSON.parse(broken.stderrLines[0] ?? "")).toMatchObject({
      code: "RAKE_INVALID_INPUT",
    });

    const missingFile = await run([
      "query",
      "--config",
      configArg(),
      "--file-dataset",
      "people=data:file-does-not-exist.json",
      "--sql",
      "SELECT * FROM people",
    ]);
    expect(missingFile.code).toBe(1);
    expect(JSON.parse(missingFile.stderrLines[0] ?? "")).toMatchObject({
      code: "RAKE_CONFIG_INVALID",
    });

    for (const descriptor of [
      "file-array.json",
      "file-unknown.json",
      "file-missing-path.json",
      "file-bad-format.json",
      "file-bad-csv.json",
      "file-null-csv.json",
      "file-csv-for-json.json",
    ]) {
      const io = await run([
        "query",
        "--config",
        configArg(),
        "--file-dataset",
        `data=data:${descriptor}`,
        "--sql",
        "SELECT * FROM data",
      ]);
      expect(io.code).toBe(1);
      expect(JSON.parse(io.stderrLines[0] ?? "")).toMatchObject({
        code: "RAKE_QUERY_INVALID",
      });
    }
  });

  it("queries an explicit scan descriptor and reports pushdown", async () => {
    const io = await run([
      "query",
      "--config",
      "scan-config.json",
      "--scan-dataset",
      "accounts=warehouse:scan-orders.json",
      "--sql",
      "SELECT name FROM accounts ORDER BY name",
      "--plugin",
      "./scan-plugin.mjs",
    ]);
    expect(io.code).toBe(0);
    expect(io.stdoutLines.map((line) => JSON.parse(line))).toEqual([
      { name: "Ada" },
      { name: "Grace" },
    ]);
    expect(io.stderrLines.join("\n")).toContain("strategy=pushdown");
    expect(io.stderrLines.join("\n")).toContain("rows 2");

    const explained = await run([
      "query",
      "--config",
      "scan-config.json",
      "--scan-dataset",
      "accounts=warehouse:scan-orders.json",
      "--sql",
      "SELECT name FROM accounts ORDER BY name",
      "--explain",
      "--plugin",
      "./scan-plugin.mjs",
    ]);
    expect(explained.code).toBe(0);
    expect(explained.stdoutLines.join("\n").length).toBeGreaterThan(0);
    expect(explained.stderrLines.join("\n")).toContain("strategy=pushdown");
  });

  it("joins file datasets with scan datasets", async () => {
    const io = await run([
      "query",
      "--config",
      "scan-mixed-config.json",
      "--dataset",
      "people=data:people.csv:csv",
      "--scan-dataset",
      "accounts=warehouse:scan-orders.json",
      "--sql",
      "SELECT p.team, a.name FROM accounts a JOIN people p ON p.name = a.name ORDER BY a.name",
      "--plugin",
      "./scan-plugin.mjs",
    ]);
    expect(io.code).toBe(0);
    expect(io.stdoutLines.map((line) => JSON.parse(line))).toEqual([
      { team: "platform", name: "Ada" },
      { team: "data", name: "Grace" },
    ]);
    expect(io.stderrLines.join("\n")).toContain("strategy=staged-scan");
    expect(io.stderrLines.join("\n")).toContain("rows 2");
  });

  it("validates scan dataset specs, files, and descriptors", async () => {
    const noDatasets = await run(["query", "--config", configArg(), "--sql", "SELECT 1"]);
    expect(noDatasets.code).toBe(1);
    expect(JSON.parse(noDatasets.stderrLines[0] ?? "")).toMatchObject({
      code: "RAKE_INVALID_INPUT",
    });

    for (const raw of ["broken", "accounts=warehouse", "accounts=warehouse:"]) {
      const invalidSpec = await run([
        "query",
        "--config",
        "scan-config.json",
        "--scan-dataset",
        raw,
        "--sql",
        "SELECT 1",
        "--plugin",
        "./scan-plugin.mjs",
      ]);
      expect(invalidSpec.code).toBe(1);
      expect(JSON.parse(invalidSpec.stderrLines[0] ?? "")).toMatchObject({
        code: "RAKE_INVALID_INPUT",
      });
    }

    const missing = await run([
      "query",
      "--config",
      "scan-config.json",
      "--scan-dataset",
      "accounts=warehouse:missing.json",
      "--sql",
      "SELECT 1",
      "--plugin",
      "./scan-plugin.mjs",
    ]);
    expect(missing.code).toBe(1);
    expect(JSON.parse(missing.stderrLines[0] ?? "")).toMatchObject({
      code: "RAKE_CONFIG_INVALID",
    });

    const broken = await run([
      "query",
      "--config",
      "scan-config.json",
      "--scan-dataset",
      "accounts=warehouse:scan-broken.json",
      "--sql",
      "SELECT 1",
      "--plugin",
      "./scan-plugin.mjs",
    ]);
    expect(broken.code).toBe(1);
    expect(JSON.parse(broken.stderrLines[0] ?? "")).toMatchObject({ code: "RAKE_INVALID_INPUT" });

    for (const descriptor of ["scan-invalid.json", "scan-array.json"]) {
      const invalid = await run([
        "query",
        "--config",
        "scan-config.json",
        "--scan-dataset",
        `accounts=warehouse:${descriptor}`,
        "--sql",
        "SELECT 1",
        "--plugin",
        "./scan-plugin.mjs",
      ]);
      expect(invalid.code).toBe(1);
      expect(JSON.parse(invalid.stderrLines[0] ?? "")).toMatchObject({
        code: "RAKE_QUERY_INVALID",
      });
    }

    const duplicate = await run([
      "query",
      "--config",
      "scan-mixed-config.json",
      "--dataset",
      "accounts=data:people.csv",
      "--scan-dataset",
      "accounts=warehouse:scan-orders.json",
      "--sql",
      "SELECT 1",
      "--plugin",
      "./scan-plugin.mjs",
    ]);
    expect(duplicate.code).toBe(1);
    expect(JSON.parse(duplicate.stderrLines[0] ?? "")).toMatchObject({
      code: "RAKE_QUERY_INVALID",
    });

    const unsupported = await run([
      "query",
      "--config",
      configArg(),
      "--scan-dataset",
      "accounts=data:scan-orders.json",
      "--sql",
      "SELECT * FROM accounts",
    ]);
    expect(unsupported.code).toBe(1);
    expect(JSON.parse(unsupported.stderrLines[0] ?? "")).toMatchObject({
      code: "RAKE_OPERATION_UNSUPPORTED",
      context: { operation: "scan" },
    });
  });

  it("includes safe bounded failure details in query errors", async () => {
    const csvError = await run([
      "query",
      "--config",
      configArg(),
      "--dataset",
      "broken=data:broken.csv",
      "--sql",
      "SELECT * FROM broken",
    ]);
    expect(csvError.code).toBe(1);
    const csvPayload = JSON.parse(csvError.stderrLines[0] ?? "") as {
      code?: string;
      message?: string;
      context?: { detail?: unknown };
    };
    expect(csvPayload).toMatchObject({
      code: "RAKE_QUERY_FAILED",
      message: 'Failed to register dataset "broken"',
      context: { dataset: "broken", format: "csv" },
    });
    const csvDetail = String(csvPayload.context?.detail);
    expect(csvDetail).toContain("Invalid Input Error");
    expect(csvDetail).not.toContain(fixture.dataDir);
    expect(csvDetail).not.toContain("\n");
    expect(csvDetail.length).toBeLessThanOrEqual(300);

    const jsonError = await run([
      "query",
      "--config",
      configArg(),
      "--dataset",
      "broken=data:broken.json:json",
      "--sql",
      "SELECT * FROM broken",
    ]);
    expect(jsonError.code).toBe(1);
    const jsonPayload = JSON.parse(jsonError.stderrLines[0] ?? "") as {
      code?: string;
      context?: { detail?: unknown };
    };
    expect(jsonPayload.code).toBe("RAKE_QUERY_FAILED");
    const jsonDetail = String(jsonPayload.context?.detail);
    expect(jsonDetail).toContain("Malformed JSON");
    expect(jsonDetail).not.toContain(fixture.dataDir);

    const sqlError = await run([
      "query",
      "--config",
      configArg(),
      "--dataset",
      "people=data:people.csv",
      "--sql",
      "SELECT FROM WHERE",
    ]);
    expect(sqlError.code).toBe(1);
    const sqlPayload = JSON.parse(sqlError.stderrLines[0] ?? "") as {
      code?: string;
      message?: string;
      context?: { detail?: unknown };
    };
    expect(sqlPayload).toMatchObject({
      code: "RAKE_QUERY_INVALID",
      message: "SQL could not be parsed or planned",
    });
    const sqlDetail = String(sqlPayload.context?.detail);
    expect(sqlDetail).toContain("Parser Error");
    expect(sqlDetail).not.toContain("\n");
    expect(sqlDetail).not.toContain("duckdb-engine");

    const outsideLiteral = path
      .join(fixture.dataDir, "people.csv")
      .replaceAll("'", "''")
      .replaceAll("\\", "/");
    const denied = await run([
      "query",
      "--config",
      configArg(),
      "--dataset",
      "people=data:people.csv",
      "--sql",
      `SELECT * FROM read_csv_auto('${outsideLiteral}')`,
    ]);
    expect(denied.code).toBe(1);
    const deniedPayload = JSON.parse(denied.stderrLines[0] ?? "") as {
      code?: string;
      message?: string;
      context?: { detail?: unknown };
    };
    expect(deniedPayload).toMatchObject({
      code: "RAKE_QUERY_FAILED",
      message: "DuckDB could not access a file required by this query",
    });
    const deniedDetail = String(deniedPayload.context?.detail);
    expect(deniedDetail).toContain("Permission Error");
    expect(deniedDetail).not.toContain(fixture.dataDir.replaceAll("\\", "/"));
    expect(deniedDetail).not.toContain(fixture.dataDir);
    expect(deniedDetail).not.toContain("\n");
  });

  it("validates and applies query timeouts", async () => {
    for (const raw of ["0", "-1", "abc", "1.5", "86400001"]) {
      const invalid = await run([
        "query",
        "--config",
        configArg(),
        "--dataset",
        "people=data:people.csv",
        "--sql",
        "SELECT 1",
        "--timeout-ms",
        raw,
      ]);
      expect(invalid.code).toBe(2);
      expect(JSON.parse(invalid.stderrLines.at(-1) ?? "")).toMatchObject({
        code: "CLI_USAGE_ERROR",
      });
    }

    const ok = await run([
      "query",
      "--config",
      configArg(),
      "--dataset",
      "people=data:people.csv",
      "--sql",
      "SELECT name FROM people ORDER BY name",
      "--timeout-ms",
      "10000",
    ]);
    expect(ok.code).toBe(0);
    expect(ok.stdoutLines.map((line) => JSON.parse(line))).toEqual([
      { name: "Ada" },
      { name: "Grace" },
    ]);
  });

  it("aborts a slow query at its deadline and removes staging", async () => {
    await withIsolatedTmp(async (tmpRoot) => {
      const io = await run([
        "query",
        "--config",
        configArg(),
        "--dataset",
        "people=data:people.csv",
        "--sql",
        "SELECT sum(a.range * b.range) FROM range(30000) a, range(30000) b",
        "--timeout-ms",
        "200",
      ]);
      expect(io.code).toBe(1);
      expect(io.stdoutLines).toEqual([]);
      expect(io.stderrLines.join("\n")).toContain("columns=");
      expect(JSON.parse(io.stderrLines.at(-1) ?? "")).toMatchObject({
        code: "RAKE_TIMEOUT",
        message: "Query timed out after 200ms",
        context: { timeoutMs: 200 },
      });
      expect(io.stderrLines.join("\n")).not.toContain("rows ");
      expect(await readdir(tmpRoot)).toEqual([]);
    });
  });

  it("aborts slow connector staging at the query deadline", async () => {
    await withIsolatedTmp(async (tmpRoot) => {
      const io = await run([
        "query",
        "--plugin",
        "./slow-scan-plugin.mjs",
        "--config",
        "slow-scan-config.json",
        "--scan-dataset",
        "accounts=slower:scan-orders.json",
        "--sql",
        "SELECT count(*) AS n FROM accounts",
        "--timeout-ms",
        "200",
      ]);
      expect(io.code).toBe(1);
      expect(io.stdoutLines).toEqual([]);
      expect(JSON.parse(io.stderrLines.at(-1) ?? "")).toMatchObject({
        code: "RAKE_TIMEOUT",
        context: { timeoutMs: 200 },
      });
      expect(await readdir(tmpRoot)).toEqual([]);
    });
  });

  it("fails with RAKE_TIMEOUT when the deadline elapses during setup", async () => {
    await withIsolatedTmp(async (tmpRoot) => {
      const io = await run([
        "query",
        "--plugin",
        "./delayed-plugin.mjs",
        "--config",
        configArg(),
        "--dataset",
        "people=data:people.csv",
        "--sql",
        "SELECT name FROM people",
        "--timeout-ms",
        "50",
      ]);
      expect(io.code).toBe(1);
      expect(io.stdoutLines).toEqual([]);
      expect(JSON.parse(io.stderrLines.at(-1) ?? "")).toMatchObject({
        code: "RAKE_TIMEOUT",
        context: { timeoutMs: 50 },
      });
      expect(await readdir(tmpRoot)).toEqual([]);
    });
  });
});
