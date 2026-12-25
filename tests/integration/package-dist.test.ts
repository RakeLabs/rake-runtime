import { existsSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { repositoryRoot, runNode } from "./helpers/subprocess.js";

/**
 * Verifies that the built `dist/` packages are usable by an external consumer
 * in a plain Node.js process, without Vitest's source aliases.
 *
 * The fixture imports every package entrypoint, checks the public exports, and
 * composes the runtime, filesystem and REST connectors, DuckDB querying, flows,
 * execution, and the shared error type. A packaging regression (missing file,
 * broken export, wrong module format) fails here before users see it.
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

const fixture = path.join(repositoryRoot, "tests", "integration", "fixtures", "consumer-dist.mjs");

const describeDist = describe.skipIf(!distReady);

describeDist("built package artifacts", () => {
  it("are importable and compose into a working consumer application", async () => {
    const result = await runNode([fixture], {
      cwd: repositoryRoot,
      env: { RAKE_REPO_ROOT: repositoryRoot },
      timeoutMs: 60_000,
    });

    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);

    const summary = JSON.parse(result.stdout) as {
      modules: string[];
      names: string[];
      contentMatches: boolean;
      statBytes: number;
      rest: { status: number; records: number };
      errorCode: string | null;
      queryRows: { name: string; total: string }[];
      flowRows: number[];
      execution: number;
    };

    expect(summary.modules).toEqual([...packageNames].sort());
    expect(summary.names).toEqual(["orders.jsonl", "people.csv"]);
    expect(summary.contentMatches).toBe(true);
    expect(summary.statBytes).toBe(
      Buffer.byteLength(
        "id,name,team\n1,Ada,platform\n2,Grace,data\n3,Linus,runtime\n4,Alan,data\n",
      ),
    );
    expect(summary.rest).toEqual({ status: 200, records: 2 });
    expect(summary.errorCode).toBe("RAKE_PATH_ESCAPE");
    expect(summary.queryRows).toEqual([
      { name: "Grace", total: "20" },
      { name: "Ada", total: "15.5" },
      { name: "Linus", total: "12" },
      { name: "Alan", total: "7.25" },
    ]);
    expect(summary.flowRows).toEqual([20, 30, 40]);
    expect(summary.execution).toBe(3);
  });
});
