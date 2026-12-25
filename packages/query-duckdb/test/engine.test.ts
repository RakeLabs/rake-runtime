import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RakeError } from "@rake/connector-sdk";
import type { QueryEngine, QueryRow } from "@rake/query";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDuckDBQueryEngine } from "../src/index.js";

let directory: string;
let engine: QueryEngine;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "rake-duckdb-test-"));
  engine = await createDuckDBQueryEngine();
});

afterEach(async () => {
  await engine.close();
  await rm(directory, { recursive: true, force: true });
});

async function write(name: string, content: string): Promise<string> {
  const path = join(directory, name);
  await writeFile(path, content);
  return path;
}

async function collect(rows: AsyncIterable<QueryRow>): Promise<QueryRow[]> {
  const collected: QueryRow[] = [];
  for await (const row of rows) {
    collected.push(row);
  }
  return collected;
}

describe("DuckDB query engine", () => {
  it("joins a CSV file and a JSONL file with a bound parameter", async () => {
    const people = await write(
      "people.csv",
      "id,name,team\n1,Ada,platform\n2,Grace,data\n3,Linus,runtime\n",
    );
    const orders = await write(
      "orders.jsonl",
      '{"orderId":1,"personId":1,"amount":10.5}\n{"orderId":2,"personId":2,"amount":20}\n{"orderId":3,"personId":1,"amount":5}\n',
    );

    await engine.registerTable({ name: "people", filePath: people, format: "csv" });
    await engine.registerTable({ name: "orders", filePath: orders, format: "jsonl" });

    const result = await engine.query(
      "SELECT p.name, sum(o.amount) AS total FROM people p JOIN orders o ON o.personId = p.id WHERE o.amount > ? GROUP BY p.name ORDER BY total DESC",
      [6],
    );
    const rows = await collect(result.rows);

    expect(result.columns.map((column) => column.name)).toEqual(["name", "total"]);
    expect(rows).toEqual([
      { name: "Grace", total: 20 },
      { name: "Ada", total: 10.5 },
    ]);
  });

  it("preserves ragged CSV rows instead of dropping them", async () => {
    const ragged = await write("ragged.csv", "id,name\n1,Ada\n2\n3,Grace,extra\n");
    await engine.registerTable({ name: "ragged", filePath: ragged, format: "csv" });

    const result = await engine.query("SELECT * FROM ragged ORDER BY id", []);
    expect(await collect(result.rows)).toEqual([
      { id: 1n, name: "Ada", column2: null },
      { id: 2n, name: null, column2: null },
      { id: 3n, name: "Grace", column2: "extra" },
    ]);

    const counted = await engine.query("SELECT count(*) AS n FROM ragged", []);
    expect(await collect(counted.rows)).toEqual([{ n: 3n }]);
  });

  it("reads a top-level JSON array and preserves nested values", async () => {
    const nested = await write(
      "nested.json",
      JSON.stringify([
        { id: 1, tags: ["a", "b"] },
        { id: 2, tags: [] },
      ]),
    );

    await engine.registerTable({
      name: "nested",
      filePath: nested,
      format: "json",
      json: { format: "array" },
    });

    const result = await engine.query("SELECT * FROM nested ORDER BY id", []);
    const rows = await collect(result.rows);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ tags: ["a", "b"] });
    expect(rows[1]).toMatchObject({ tags: [] });
  });

  it("binds string, boolean, bigint, and null parameters", async () => {
    const result = await engine.query(
      "SELECT ?::VARCHAR AS s, ?::BOOLEAN AS b, ?::BIGINT AS n, ?::VARCHAR AS z",
      ["hello", true, 42n, null],
    );
    const rows = await collect(result.rows);
    expect(rows).toEqual([{ s: "hello", b: true, n: 42n, z: null }]);
  });

  it("returns an engine plan", async () => {
    const people = await write("people.csv", "id,name\n1,Ada\n");
    await engine.registerTable({ name: "people", filePath: people, format: "csv" });

    const plan = await engine.explain("SELECT name FROM people WHERE id = ?", [1]);
    expect(plan.length).toBeGreaterThan(0);
    expect(plan).toMatch(/READ_CSV|CSV|Scan|SCAN/iu);
  });

  it("interrupts an in-flight query and remains usable", async () => {
    const result = await engine.query("SELECT count(*) FROM range(200000) a, range(200000) b", []);
    result.abort();

    await expect(collect(result.rows)).rejects.toThrow(/interrupt/iu);

    const after = await engine.query("SELECT 1 AS ok", []);
    await expect(collect(after.rows)).resolves.toEqual([{ ok: 1 }]);
  });

  it("streams a large fixture and frees the result on early close", async () => {
    const rows = ["id,value"];
    for (let index = 0; index < 50_000; index += 1) {
      rows.push(`${index},${index % 100}`);
    }
    const big = await write("big.csv", `${rows.join("\n")}\n`);
    await engine.registerTable({ name: "big", filePath: big, format: "csv" });

    const streamed = await engine.query("SELECT id FROM big ORDER BY id", []);
    const iterator = streamed.rows[Symbol.asyncIterator]();
    const first = await iterator.next();
    expect(first.done).toBe(false);
    expect(first.value).toEqual({ id: 0n });
    await streamed.close();

    const counted = await engine.query("SELECT count(*) AS total FROM big", []);
    const [row] = await collect(counted.rows);
    expect(row?.total).toBe(50_000n);
  });

  it("rejects multi-statement and mutating SQL", async () => {
    await expect(engine.query("SELECT 1; DROP TABLE x", [])).rejects.toMatchObject({
      code: "RAKE_QUERY_INVALID",
    });
    await expect(engine.query("CREATE TABLE x (id INTEGER)", [])).rejects.toMatchObject({
      code: "RAKE_QUERY_INVALID",
    });
    await expect(engine.explain("DROP TABLE x", [])).rejects.toMatchObject({
      code: "RAKE_QUERY_INVALID",
    });
  });

  it("rejects invalid table names and options", async () => {
    const csv = await write("data.csv", "id\n1\n");
    await expect(
      engine.registerTable({ name: "not a table", filePath: csv, format: "csv" }),
    ).rejects.toMatchObject({ code: "RAKE_QUERY_INVALID" });
    await expect(
      engine.registerTable({
        name: "data",
        filePath: csv,
        format: "csv",
        csv: { delimiter: "::" },
      }),
    ).rejects.toMatchObject({ code: "RAKE_QUERY_INVALID" });
  });

  it("validates engine options", async () => {
    await expect(createDuckDBQueryEngine({ threads: 0 })).rejects.toMatchObject({
      code: "RAKE_QUERY_INVALID",
    });
    await expect(createDuckDBQueryEngine({ memoryLimit: " " })).rejects.toMatchObject({
      code: "RAKE_QUERY_INVALID",
    });
    await expect(createDuckDBQueryEngine({ allowedDirectories: [" "] })).rejects.toMatchObject({
      code: "RAKE_QUERY_INVALID",
    });
  });

  it("confines filesystem access to allowedDirectories", async () => {
    const outside = await mkdtemp(join(tmpdir(), "rake-duckdb-outside-"));
    const secret = join(outside, "secret.txt");
    await writeFile(secret, "TOP-SECRET", "utf8");
    const confined = await createDuckDBQueryEngine({ allowedDirectories: [directory] });
    try {
      const inside = await write("inside.csv", "id\n1\n");
      await confined.registerTable({ name: "inside", filePath: inside, format: "csv" });
      const allowed = await confined.query("SELECT * FROM inside", []);
      await expect(collect(allowed.rows)).resolves.toEqual([{ id: 1n }]);

      const literal = `'${secret.replaceAll("'", "''")}'`;
      await expect(
        (async () => {
          const result = await confined.query(`SELECT * FROM read_text(${literal})`, []);
          try {
            return await collect(result.rows);
          } finally {
            await result.close();
          }
        })(),
      ).rejects.toThrow(/could not access a file/iu);

      const parentLiteral = `'${tmpdir().replaceAll("'", "''")}'`;
      await expect(
        (async () => {
          const result = await confined.query(`SELECT * FROM glob(${parentLiteral} || '/*')`, []);
          try {
            return await collect(result.rows);
          } finally {
            await result.close();
          }
        })(),
      ).rejects.toThrow(/could not access a file/iu);
    } finally {
      await confined.close();
      await rm(outside, { recursive: true, force: true });
    }
  });

  it("adds safe bounded details for parse and permission failures", async () => {
    const badCsv = await write("bad.csv", 'id,name\n1,"unterminated\n');
    const csvError = await engine
      .registerTable({ name: "bad", filePath: badCsv, format: "csv" })
      .then(
        () => {
          throw new Error("Expected malformed CSV registration to fail");
        },
        (reason: unknown) => reason,
      );
    expect(csvError).toMatchObject({
      code: "RAKE_QUERY_FAILED",
      message: 'Failed to register dataset "bad"',
      context: { dataset: "bad", format: "csv" },
    });
    const csvDetail = String((csvError as RakeError).context.detail);
    expect(csvDetail).toContain("Invalid Input Error");
    expect(csvDetail).not.toContain(directory.replaceAll("\\", "/"));
    expect(csvDetail).not.toContain("\n");
    expect(csvDetail.length).toBeLessThanOrEqual(300);

    const badJson = await write("bad.json", "{not json");
    const jsonError = await engine
      .registerTable({ name: "bad_json", filePath: badJson, format: "json" })
      .then(
        () => {
          throw new Error("Expected malformed JSON registration to fail");
        },
        (reason: unknown) => reason,
      );
    expect(jsonError).toMatchObject({ code: "RAKE_QUERY_FAILED" });
    const jsonDetail = String((jsonError as RakeError).context.detail);
    expect(jsonDetail).toContain("Malformed JSON");
    expect(jsonDetail).not.toContain(directory.replaceAll("\\", "/"));
    expect(jsonDetail).not.toContain("\n");

    const sqlError = await engine.query("SELECT FROM WHERE", []).then(
      () => {
        throw new Error("Expected malformed SQL to fail");
      },
      (reason: unknown) => reason,
    );
    expect(sqlError).toMatchObject({
      code: "RAKE_QUERY_INVALID",
      message: "SQL could not be parsed or planned",
    });
    const sqlDetail = String((sqlError as RakeError).context.detail);
    expect(sqlDetail).toContain("Parser Error");
    expect(sqlDetail).not.toContain("DuckDBConnection");
    expect(sqlDetail).not.toContain("\n");

    const outside = await mkdtemp(join(tmpdir(), "rake-duckdb-detail-"));
    try {
      const secret = join(outside, "secret.txt");
      await writeFile(secret, "TOP-SECRET-DETAIL", "utf8");
      const confined = await createDuckDBQueryEngine({ allowedDirectories: [directory] });
      try {
        const literal = `'${secret.replaceAll("'", "''")}'`;
        const denied = await confined.query(`SELECT * FROM read_text(${literal})`, []).then(
          () => {
            throw new Error("Expected confined read to fail");
          },
          (reason: unknown) => reason,
        );
        expect(denied).toMatchObject({
          code: "RAKE_QUERY_FAILED",
          message: "DuckDB could not access a file required by this query",
        });
        const deniedDetail = String((denied as RakeError).context.detail);
        expect(deniedDetail).toContain("Permission Error");
        expect(deniedDetail).not.toContain(secret.replaceAll("\\", "/"));
        expect(deniedDetail).not.toContain("TOP-SECRET-DETAIL");
        expect(deniedDetail).not.toContain("\n");
        expect(JSON.stringify(denied)).not.toContain("TOP-SECRET-DETAIL");
      } finally {
        await confined.close();
      }
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it("refuses to re-enable external access at runtime", async () => {
    await expect(engine.query("SET enable_external_access = true", [])).rejects.toMatchObject({
      code: "RAKE_QUERY_INVALID",
    });
  });

  it("closes idempotently", async () => {
    await engine.close();
    await engine.close();
  });
});
