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
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const PEOPLE = "id,name,team\n1,Ada,platform\n2,Grace,data\n3,Linus,runtime\n";
const ORDERS =
  '{"orderId":1,"person_id":1,"amount":10.5}\n{"orderId":2,"person_id":2,"amount":20}\n{"orderId":3,"person_id":1,"amount":5}\n';

function collect(rows: AsyncIterable<QueryRow>): Promise<QueryRow[]> {
  return (async () => {
    const collected: QueryRow[] = [];
    for await (const row of rows) {
      collected.push(row);
    }
    return collected;
  })();
}

describe("direct local scan through DuckDB", () => {
  let localRoot: string;
  let stagingRoot: string;
  let rake: Rake;
  let service: QueryService;
  let people: QueryDataset;
  let orders: QueryDataset;

  beforeEach(async () => {
    localRoot = await fs.mkdtemp(path.join(os.tmpdir(), "rake-direct-local-"));
    stagingRoot = await fs.mkdtemp(path.join(os.tmpdir(), "rake-direct-staging-"));
    await fs.writeFile(path.join(localRoot, "people.csv"), PEOPLE);
    await fs.writeFile(path.join(localRoot, "orders.jsonl"), ORDERS);

    rake = await Rake.create({
      connectors: [filesystemConnector],
      sources: {
        local: { connector: "filesystem", config: { root: localRoot } },
      },
    });

    service = createQueryService({
      engine: () =>
        createDuckDBQueryEngine({
          allowedDirectories: [localRoot, stagingRoot],
        }),
      tempRoot: stagingRoot,
      directScan: { allowedDirectories: [localRoot] },
    });

    people = {
      name: "people",
      source: rake.source("local"),
      sourceName: "local",
      path: "people.csv",
      directPath: path.join(localRoot, "people.csv"),
      format: "csv",
    };
    orders = {
      name: "orders",
      source: rake.source("local"),
      sourceName: "local",
      path: "orders.jsonl",
      format: "jsonl",
    };
  });

  afterEach(async () => {
    await service.close();
    await rake.close();
    await fs.rm(localRoot, { recursive: true, force: true });
    await fs.rm(stagingRoot, { recursive: true, force: true });
  });

  it("reads one dataset in place, stages another, and matches staged results", async () => {
    const sql =
      "SELECT p.name, sum(o.amount) AS total FROM people p JOIN orders o ON o.person_id = p.id WHERE o.amount > ? GROUP BY p.name ORDER BY total DESC";
    const params = [6];

    const direct = await service.query([people, orders], sql, params);
    const directRows = await collect(direct.rows);
    const directBytes = (await fs.stat(path.join(localRoot, "people.csv"))).size;

    expect(direct.plan.engine).toBe("duckdb");
    expect(direct.plan.strategy).toBe("staged-scan");
    expect(direct.plan.datasets).toEqual([
      expect.objectContaining({
        name: "people",
        strategy: "direct-scan",
        stagedBytes: 0,
        stagedRecords: undefined,
        directBytes,
        file: "people.csv",
      }),
      expect.objectContaining({
        name: "orders",
        strategy: "staged-scan",
        stagedRecords: 3,
      }),
    ]);
    expect(direct.plan.notes.some((note) => /mixed dataset strategies/iu.test(note))).toBe(true);
    expect(await fs.readdir(stagingRoot)).toEqual([]);

    const staged = await service.query(
      [
        {
          name: "people",
          source: people.source,
          sourceName: "local",
          path: "people.csv",
          format: "csv",
        },
        orders,
      ],
      sql,
      params,
    );
    const stagedRows = await collect(staged.rows);
    expect(staged.plan.strategy).toBe("staged-scan");
    expect(staged.plan.datasets.every((dataset) => dataset.strategy === "staged-scan")).toBe(true);
    expect(directRows).toEqual(stagedRows);
    expect(directRows).toEqual([
      { name: "Grace", total: 20 },
      { name: "Ada", total: 10.5 },
    ]);
    expect(await fs.readdir(stagingRoot)).toEqual([]);
  });

  it("reports direct-scan when every dataset is read in place", async () => {
    const result = await service.query(
      [
        {
          name: "people",
          source: people.source,
          sourceName: "local",
          path: "people.csv",
          format: "csv",
        },
      ],
      "SELECT count(*) AS n FROM people",
    );
    expect(await collect(result.rows)).toEqual([{ n: 3n }]);
    expect(result.plan.strategy).toBe("staged-scan");

    const direct = await service.query([people], "SELECT count(*) AS n FROM people");
    expect(await collect(direct.rows)).toEqual([{ n: 3n }]);
    expect(direct.plan.strategy).toBe("direct-scan");
    expect(direct.plan.datasets[0]?.strategy).toBe("direct-scan");
  });

  it("rejects a direct path outside the policy before DuckDB can read it", async () => {
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), "rake-direct-outside-"));
    try {
      const file = path.join(outside, "secret.csv");
      await fs.writeFile(file, "id\n1\n");
      await expect(
        service.query([{ ...people, directPath: file }], "SELECT * FROM people"),
      ).rejects.toMatchObject({ code: "RAKE_QUERY_INVALID" });
    } finally {
      await fs.rm(outside, { recursive: true, force: true });
    }
  });
});
