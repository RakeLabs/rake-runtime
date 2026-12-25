import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { filesystemConnector } from "@rake/connector-filesystem";
import { createSftpConnector } from "@rake/connector-sftp";
import { Rake, RakeError } from "@rake/core";
import {
  createQueryService,
  type QueryDataset,
  type QueryRow,
  type QueryService,
} from "@rake/query";
import { createDuckDBQueryEngine } from "@rake/query-duckdb";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createFakeServer } from "../../packages/connector-sftp/test/fake-transport.js";
import { TEST_HOST_KEY } from "../../packages/connector-sftp/test/helpers.js";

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

describe("query end-to-end over local filesystem and SFTP", () => {
  let localRoot: string;
  let stagingRoot: string;
  let rake: Rake;
  let service: QueryService;
  let people: QueryDataset;
  let orders: QueryDataset;

  beforeEach(async () => {
    localRoot = await fs.mkdtemp(path.join(os.tmpdir(), "rake-query-local-"));
    stagingRoot = await fs.mkdtemp(path.join(os.tmpdir(), "rake-query-staging-"));
    await fs.writeFile(path.join(localRoot, "people.csv"), PEOPLE);

    const fake = createFakeServer({
      files: [{ path: "/export/orders.jsonl", content: ORDERS }],
      chunkSize: 3,
    });

    rake = await Rake.create({
      connectors: [filesystemConnector, createSftpConnector(fake.factory)],
      sources: {
        local: { connector: "filesystem", config: { root: localRoot } },
        archive: {
          connector: "sftp",
          config: {
            host: "sftp.example.test",
            username: "deploy",
            root: "/export",
            passwordSecret: "sftp/password",
            hostKeys: [TEST_HOST_KEY],
          },
        },
      },
      secrets: {
        get(reference: string): string {
          if (reference === "sftp/password") {
            return "runtime-resolved-secret";
          }
          throw new RakeError("RAKE_CONFIG_INVALID", `Unexpected secret ${reference}`);
        },
      },
    });

    service = createQueryService({
      engine: () => createDuckDBQueryEngine(),
      tempRoot: stagingRoot,
      limits: {
        maxBytesPerDataset: 8 * 1024 * 1024,
        maxTotalStagedBytes: 16 * 1024 * 1024,
        maxStagingRecords: 500_000,
        maxResultRows: 1_000_000,
      },
    });

    people = {
      name: "people",
      source: rake.source("local"),
      sourceName: "local",
      path: "people.csv",
      format: "csv",
    };
    orders = {
      name: "orders",
      source: rake.source("archive"),
      sourceName: "archive",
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

  it("joins, filters, and aggregates local and SFTP datasets in one query", async () => {
    const result = await service.query(
      [people, orders],
      "SELECT p.name, sum(o.amount) AS total FROM people p JOIN orders o ON o.person_id = p.id WHERE o.amount > ? GROUP BY p.name ORDER BY total DESC",
      [6],
    );

    expect(await collect(result.rows)).toEqual([
      { name: "Grace", total: 20 },
      { name: "Ada", total: 10.5 },
    ]);
    expect(result.plan.engine).toBe("duckdb");
    expect(result.plan.strategy).toBe("staged-scan");
    expect(result.plan.datasets).toEqual([
      expect.objectContaining({
        name: "people",
        source: "local",
        format: "csv",
        strategy: "staged-scan",
        stagedRecords: 4,
      }),
      expect.objectContaining({
        name: "orders",
        source: "archive",
        format: "jsonl",
        strategy: "staged-scan",
        stagedRecords: 3,
      }),
    ]);
    expect(await fs.readdir(stagingRoot)).toEqual([]);
  });

  it("explains a query with staging metadata", async () => {
    const explained = await service.explain(
      [people, orders],
      "SELECT count(*) FROM people JOIN orders ON orders.person_id = people.id",
    );

    expect(explained.enginePlan.length).toBeGreaterThan(0);
    expect(explained.plan.datasets.map((dataset) => dataset.strategy)).toEqual([
      "staged-scan",
      "staged-scan",
    ]);
    expect(explained.plan.notes.length).toBeGreaterThan(0);
    expect(await fs.readdir(stagingRoot)).toEqual([]);
  });

  it("cancels a query, removes staging, and remains usable", async () => {
    const big = ["id,value"];
    for (let index = 0; index < 20_000; index += 1) {
      big.push(`${index},${index}`);
    }
    await fs.writeFile(path.join(localRoot, "big.csv"), `${big.join("\n")}\n`);

    const controller = new AbortController();
    const result = await service.query(
      [
        {
          name: "big",
          source: rake.source("local"),
          sourceName: "local",
          path: "big.csv",
          format: "csv",
        },
      ],
      "SELECT count(*) AS total FROM big a, big b",
      [],
      { signal: controller.signal },
    );

    const pending = collect(result.rows);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: "RAKE_ABORTED" });
    expect(await fs.readdir(stagingRoot)).toEqual([]);

    const after = await service.query([people], "SELECT count(*) AS total FROM people");
    expect(await collect(after.rows)).toEqual([{ total: 3n }]);
  });

  it("streams a large result without materializing it", async () => {
    const rows = ["id,value"];
    for (let index = 0; index < 100_000; index += 1) {
      rows.push(`${index},${index % 100}`);
    }
    await fs.writeFile(path.join(localRoot, "big.csv"), `${rows.join("\n")}\n`);

    const big: QueryDataset = {
      name: "big",
      source: rake.source("local"),
      sourceName: "local",
      path: "big.csv",
      format: "csv",
    };

    const streamed = await service.query([big], "SELECT id FROM big ORDER BY id");
    expect(streamed.plan.datasets[0]?.stagedBytes).toBeGreaterThan(500_000);

    const seen: QueryRow[] = [];
    for await (const row of streamed.rows) {
      seen.push(row);
      break;
    }
    expect(seen).toEqual([{ id: 0n }]);
    await streamed.close();
    expect(await fs.readdir(stagingRoot)).toEqual([]);

    const counted = await service.query([big], "SELECT count(*) AS total FROM big");
    expect(await collect(counted.rows)).toEqual([{ total: 100_000n }]);
  });

  it("closes the service and runtime idempotently", async () => {
    await service.query([people], "SELECT 1");
    await service.close();
    await service.close();
    await rake.close();
    await rake.close();
  });
});
