import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { filesystemConnector } from "@rake/connector-filesystem";
import { Rake } from "@rake/core";
import {
  createQueryService,
  type QueryDataset,
  type QueryRow,
  type QueryService,
} from "@rake/query";
import { createDuckDBQueryEngine } from "@rake/query-duckdb";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * Data-shape edge cases through the real filesystem connector, staging layer,
 * and DuckDB adapter. The synthetic fixtures cover inputs that an ordinary
 * happy-path test misses: BOMs, CRLF, quoted newlines, ragged rows, very long
 * fields, empty files, malformed JSONL, unicode paths, and staged-byte limits.
 */

function collect(rows: AsyncIterable<QueryRow>): Promise<QueryRow[]> {
  return (async () => {
    const collected: QueryRow[] = [];
    for await (const row of rows) {
      collected.push(row);
    }
    return collected;
  })();
}

describe("query data-shape edge cases", () => {
  let root: string;
  let stagingRoot: string;
  let rake: Rake;
  let service: QueryService;

  function dataset(name: string, file: string, format: "csv" | "jsonl" = "csv"): QueryDataset {
    return {
      name,
      source: rake.source("local"),
      sourceName: "local",
      path: file,
      format,
    };
  }

  async function write(name: string, content: string): Promise<void> {
    const filePath = path.join(root, name);
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, content);
  }

  beforeAll(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "rake-edge-cases-"));
    stagingRoot = await fs.mkdtemp(path.join(os.tmpdir(), "rake-edge-staging-"));

    rake = await Rake.create({
      connectors: [filesystemConnector],
      sources: {
        local: { connector: "filesystem", config: { root } },
      },
    });
    service = createQueryService({
      // Narrow DuckDB to the staging root so the confinement test below cannot
      // read the source directory directly.
      engine: () => createDuckDBQueryEngine({ allowedDirectories: [stagingRoot] }),
      tempRoot: stagingRoot,
    });
  });

  afterAll(async () => {
    await service.close();
    await rake.close();
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(stagingRoot, { recursive: true, force: true });
  });

  it("reads a UTF-8 BOM, CRLF line endings, and quoted fields with commas and newlines", async () => {
    await write("combo.csv", '\uFEFFid,name\r\n1,"Ada, A."\r\n2,"line1\r\nline2"\r\n');

    const result = await service.query(
      [dataset("combo", "combo.csv")],
      "SELECT id, name FROM combo ORDER BY id",
    );

    expect(await collect(result.rows)).toEqual([
      { id: 1n, name: "Ada, A." },
      { id: 2n, name: "line1\r\nline2" },
    ]);
    expect(await fs.readdir(stagingRoot)).toEqual([]);
  });

  it("treats empty and header-only CSV files as zero rows", async () => {
    await write("header-only.csv", "id,name\n");
    await write("empty.csv", "");

    const headerOnly = await service.query(
      [dataset("header_only", "header-only.csv")],
      "SELECT count(*) AS n FROM header_only",
    );
    expect(await collect(headerOnly.rows)).toEqual([{ n: 0n }]);

    const empty = await service.query(
      [dataset("empty", "empty.csv")],
      "SELECT count(*) AS n FROM empty",
    );
    expect(await collect(empty.rows)).toEqual([{ n: 0n }]);
  });

  it("preserves ragged CSV rows instead of silently dropping them", async () => {
    await write("ragged.csv", "id,name\n1,Ada\n2\n3,Grace,extra\n");

    const result = await service.query(
      [dataset("ragged", "ragged.csv")],
      "SELECT * FROM ragged ORDER BY id",
    );

    expect(await collect(result.rows)).toEqual([
      { id: 1n, name: "Ada", column2: null },
      { id: 2n, name: null, column2: null },
      { id: 3n, name: "Grace", column2: "extra" },
    ]);
  });

  it("round-trips a one-megabyte field without truncation", async () => {
    const value = `start-${"x".repeat(1024 * 1024)}-end`;
    await write("long.csv", `id,value\n1,${value}\n`);

    const result = await service.query(
      [dataset("long", "long.csv")],
      "SELECT length(value) AS n, right(value, 3) AS tail FROM long",
    );

    expect(await collect(result.rows)).toEqual([{ n: BigInt(value.length), tail: "end" }]);
  });

  it("ignores blank JSONL lines and rejects invalid JSONL", async () => {
    await write("blank.jsonl", '{"id":1}\n\n{"id":2}\n');
    const blank = await service.query(
      [dataset("blank", "blank.jsonl", "jsonl")],
      "SELECT count(*) AS n FROM blank",
    );
    expect(await collect(blank.rows)).toEqual([{ n: 2n }]);

    await write("bad.jsonl", '{"id":1}\n{"id":\n');
    await expect(
      service.query([dataset("bad", "bad.jsonl", "jsonl")], "SELECT count(*) AS n FROM bad"),
    ).rejects.toMatchObject({ code: "RAKE_QUERY_FAILED" });
    expect(await fs.readdir(stagingRoot)).toEqual([]);
  });

  it("reads a dataset from a nested path with spaces and non-ASCII characters", async () => {
    await write("nested dir/döta 2026.csv", "id\n1\n2\n");

    const result = await service.query(
      [dataset("unicode_path", "nested dir/döta 2026.csv")],
      "SELECT count(*) AS n FROM unicode_path",
    );
    expect(await collect(result.rows)).toEqual([{ n: 2n }]);
  });

  it("removes staging after a byte-limit failure and stays usable", async () => {
    await write("too-big.csv", `id,value\n1,${"y".repeat(256)}\n`);

    const limited: QueryDataset = {
      ...dataset("too_big", "too-big.csv"),
      maxBytes: 32,
    };
    await expect(
      service.query([limited], "SELECT count(*) AS n FROM too_big"),
    ).rejects.toMatchObject({ code: "RAKE_LIMIT_EXCEEDED" });
    expect(await fs.readdir(stagingRoot)).toEqual([]);

    const after = await service.query(
      [dataset("combo", "combo.csv")],
      "SELECT count(*) AS n FROM combo",
    );
    expect(await collect(after.rows)).toEqual([{ n: 2n }]);
  });

  it("denies direct DuckDB reads outside the staging root", async () => {
    const secret = path.join(root, "secret.csv");
    await write("secret.csv", "secret\nTOP-SECRET-VALUE\n");

    const error = await service
      .query(
        [dataset("combo", "combo.csv")],
        `SELECT * FROM read_csv('${secret.replaceAll("\\", "/")}')`,
      )
      .then(
        () => {
          throw new Error("Expected the confined read to fail");
        },
        (reason: unknown) => reason,
      );

    expect(error).toMatchObject({ code: "RAKE_QUERY_FAILED" });
    expect(JSON.stringify(error)).not.toContain("TOP-SECRET-VALUE");
    expect(await fs.readdir(stagingRoot)).toEqual([]);
  });

  it("rejects an unknown query against a valid dataset without leaking staging files", async () => {
    await expect(
      service.query([dataset("combo", "combo.csv")], "SELECT missing FROM combo"),
    ).rejects.toMatchObject({ code: "RAKE_QUERY_INVALID" });
    expect(await fs.readdir(stagingRoot)).toEqual([]);
  });
});
