import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  parseJsonLines,
  repositoryRoot,
  runNode,
  type ProcessResult,
} from "./helpers/subprocess.js";

/**
 * Runs every documented example exactly as its README says to.
 *
 * The examples resolve the workspace packages through pnpm junctions and the
 * built `dist/` output, so this catches broken packaging, missing exports,
 * accidentally source-only imports, and READMEs whose commands no longer work.
 * It skips before `pnpm build` has produced every package.
 */

const packageNames = [
  "connector-sdk",
  "core",
  "connector-filesystem",
  "connector-sftp",
  "connector-postgres",
  "connector-rest",
  "query",
  "query-duckdb",
  "flow",
  "execution",
  "cli",
] as const;

const distReady = packageNames.every((name) =>
  existsSync(path.join(repositoryRoot, "packages", name, "dist", "index.js")),
);

const examples = {
  filesystemList: path.join(repositoryRoot, "examples", "filesystem-list"),
  fileQuery: path.join(repositoryRoot, "examples", "file-query"),
  postgresScanQuery: path.join(repositoryRoot, "examples", "postgres-scan-query"),
  flowExecution: path.join(repositoryRoot, "examples", "flow-execution"),
  cli: path.join(repositoryRoot, "examples", "cli"),
} as const;

function dependenciesLinked(directory: string): boolean {
  const manifest = JSON.parse(readFileSync(path.join(directory, "package.json"), "utf8")) as {
    dependencies?: Record<string, string>;
  };
  return Object.keys(manifest.dependencies ?? {}).every((dependency) =>
    existsSync(path.join(directory, "node_modules", dependency)),
  );
}

const linksReady = Object.values(examples).every(dependenciesLinked);

const describeExamples = describe.skipIf(!distReady || !linksReady);
const cliBin = path.join(repositoryRoot, "packages", "cli", "bin", "rake.mjs");

const livePostgresEnabled = Boolean(
  process.env.RAKE_POSTGRES_HOST &&
    process.env.RAKE_POSTGRES_DATABASE &&
    process.env.RAKE_POSTGRES_USER,
);

function runExample(
  directory: string,
  options: { readonly env?: NodeJS.ProcessEnv; readonly timeoutMs?: number } = {},
): Promise<ProcessResult> {
  return runNode([path.join(directory, "src", "index.mjs")], {
    cwd: directory,
    ...(options.env === undefined ? {} : { env: options.env }),
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
  });
}

function runExampleCli(directory: string, args: readonly string[]): Promise<ProcessResult> {
  return runNode([cliBin, ...args], { cwd: directory });
}

describeExamples("runnable examples", () => {
  it("filesystem-list lists and streams synthetic data", async () => {
    const result = await runExample(examples.filesystemList);
    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("source: data (filesystem v0.1.0)");
    expect(result.stdout).toContain("capabilities: storage.list, storage.stat, storage.read");
    expect(result.stdout).toContain("people.csv");
    expect(result.stdout).toContain("--- people.csv ---");
    expect(result.stdout).toContain("name,role,team");
    expect(result.stdout).toContain("Ada,engineer,platform");
  });

  it("file-query stages CSV and JSONL and joins them with SQL", async () => {
    const result = await runExample(examples.fileQuery);
    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("orders source: local");
    expect(result.stdout).toContain("engine: duckdb");
    expect(result.stdout).toContain("strategy: staged-scan");
    expect(result.stdout).toContain("staged people: local csv");
    expect(result.stdout).toContain("staged orders: local jsonl");
    expect(result.stdout).toContain("data      Grace   20");
    expect(result.stdout).toContain("runtime   Linus   12");
    expect(result.stdout).toContain("platform  Ada     10.5");
    expect(result.stdout).toContain("engine plan (first lines):");
  });

  it("postgres-scan-query falls back to local CSV snapshots offline", async () => {
    const result = await runExample(examples.postgresScanQuery, {
      env: {
        RAKE_POSTGRES_HOST: "",
        RAKE_POSTGRES_DATABASE: "",
        RAKE_POSTGRES_USER: "",
        RAKE_POSTGRES_PORT: "",
        RAKE_POSTGRES_PASSWORD: "",
        RAKE_POSTGRES_SSL: "",
      },
    });
    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("orders source: local fallback");
    expect(result.stdout).toContain("engine: duckdb");
    expect(result.stdout).toContain(
      "dataset owners: staged-scan (local, csv, owners.csv, 5 records)",
    );
    expect(result.stdout).toContain(
      "dataset orders: staged-scan (local, csv, orders-filtered.csv, 5 records)",
    );
    expect(result.stdout).toContain("Grace   20");
    expect(result.stdout).toContain("Linus   12");
    expect(result.stdout).toContain("Ada     10");
    expect(result.stdout).toContain("Alan    7");
    expect(result.stdout).not.toContain("pushdown");
  });

  it.skipIf(!livePostgresEnabled)(
    "postgres-scan-query pushes down a PostgreSQL scan and joins with local CSV",
    async () => {
      const result = await runExample(examples.postgresScanQuery, { timeoutMs: 15_000 });
      expect(result.stderr).toBe("");
      expect(result.code).toBe(0);
      expect(result.stdout).toContain(
        "orders source: postgres (caller-described pushed-down scan)",
      );
      expect(result.stdout).toContain("engine: duckdb");
      expect(result.stdout).toContain(
        "dataset owners: staged-scan (local, csv, owners.csv, 5 records)",
      );
      expect(result.stdout).toMatch(
        /dataset orders: pushdown \(warehouse, jsonl, public\.rake_example_orders_[a-f0-9]{12}, 4 records\)/u,
      );
      expect(result.stdout).toContain("Grace   20");
      expect(result.stdout).toContain("Linus   12");
      expect(result.stdout).toContain("Ada     10");
      expect(result.stdout).toContain("Alan    7");
      expect(result.stdout).toContain("Pushdown datasets");
    },
  );

  it("flow-execution runs a flow plus embedded and isolated execution", async () => {
    const result = await runExample(examples.flowExecution);
    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("flow batches:");
    expect(result.stdout).toContain(
      "embedded event sequence: started -> progress -> item -> progress -> item -> progress -> item -> completed",
    );
    expect(result.stdout).toContain("isolated sum: 183.3 mode: isolated");
  });

  it("cli example validates, lists, and queries through the built CLI", async () => {
    const validated = await runExampleCli(examples.cli, [
      "config",
      "validate",
      "--config",
      "rake.json",
    ]);
    expect(validated.code).toBe(0);
    expect(validated.stdout).toContain("Configuration OK");
    expect(validated.stdout).toContain("data (filesystem)");

    const listed = await runExampleCli(examples.cli, [
      "run",
      "--config",
      "rake.json",
      "--source",
      "data",
      "--operation",
      "list",
      "--input-file",
      "input.json",
    ]);
    expect(listed.code).toBe(0);
    const listing = JSON.parse(listed.stdout) as { entries: { name: string }[] };
    expect(listing.entries.map((entry) => entry.name)).toContain("people.csv");

    const queried = await runExampleCli(examples.cli, [
      "query",
      "--config",
      "rake.json",
      "--dataset",
      "people=data:data/people.csv:csv",
      "--sql",
      "SELECT team, count(*) AS n FROM people GROUP BY team ORDER BY team",
    ]);
    expect(queried.code).toBe(0);
    expect(parseJsonLines(queried.stdout)).toEqual([
      { team: "data", n: "1" },
      { team: "platform", n: "2" },
    ]);
    expect(queried.stderr).toContain("columns=team,n strategy=staged-scan");
    expect(queried.stderr).toContain("rows 2");
  });
});
