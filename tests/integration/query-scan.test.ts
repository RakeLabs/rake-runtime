import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { InvokeOptions, OperationInvoker } from "@rake/connector-sdk";
import { RakeError } from "@rake/connector-sdk";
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
const FILTERED_ORDERS = "person_id,amount\n1,10.5\n2,20\n";

const ALL_ROWS = [
  { person_id: 1, amount: 10.5 },
  { person_id: 1, amount: 5 },
  { person_id: 2, amount: 20 },
  { person_id: 3, amount: 1 },
];

function collect(rows: AsyncIterable<QueryRow>): Promise<QueryRow[]> {
  return (async () => {
    const collected: QueryRow[] = [];
    for await (const row of rows) {
      collected.push(row);
    }
    return collected;
  })();
}

/** Emulates a connector scan that applies the descriptor's predicate itself. */
function createScanSource(): OperationInvoker & { readonly inputs: unknown[] } {
  const inputs: unknown[] = [];
  return {
    inputs,
    async execute(): Promise<never> {
      throw new RakeError("RAKE_OPERATION_UNSUPPORTED", "execute is not implemented");
    },
    stream(operation: string, input: unknown, options?: InvokeOptions) {
      inputs.push(input);
      if (operation !== "scan") {
        throw new RakeError("RAKE_OPERATION_UNSUPPORTED", `unsupported ${operation}`);
      }
      const descriptor = input as {
        columns?: readonly string[];
        where?: readonly { column: string; op: string; value: unknown }[];
      };
      if (descriptor.columns === undefined || descriptor.where === undefined) {
        throw new RakeError("RAKE_INVALID_INPUT", "test scan expects projection and predicate");
      }
      const columns = descriptor.columns;
      const where = descriptor.where;
      return (async function* (): AsyncGenerator<unknown, void, undefined> {
        for (const row of ALL_ROWS) {
          if (options?.signal?.aborted === true) {
            throw new RakeError("RAKE_ABORTED", "scan aborted");
          }
          if (
            !where.every(
              (predicate) => row[predicate.column as "amount"] >= (predicate.value as number),
            )
          ) {
            continue;
          }
          yield Object.fromEntries(columns.map((column) => [column, row[column as "amount"]]));
        }
      })();
    },
  };
}

describe("pushdown scan through DuckDB", () => {
  let localRoot: string;
  let stagingRoot: string;
  let rake: Rake;
  let service: QueryService;

  beforeEach(async () => {
    localRoot = await fs.mkdtemp(path.join(os.tmpdir(), "rake-scan-local-"));
    stagingRoot = await fs.mkdtemp(path.join(os.tmpdir(), "rake-scan-staging-"));
    await fs.writeFile(path.join(localRoot, "people.csv"), PEOPLE);
    await fs.writeFile(path.join(localRoot, "orders-filtered.csv"), FILTERED_ORDERS);
    rake = await Rake.create({
      connectors: [filesystemConnector],
      sources: { local: { connector: "filesystem", config: { root: localRoot } } },
    });
    service = createQueryService({
      engine: () =>
        createDuckDBQueryEngine({
          allowedDirectories: [localRoot, stagingRoot],
        }),
      tempRoot: stagingRoot,
    });
  });

  afterEach(async () => {
    await service.close();
    await rake.close();
    await fs.rm(localRoot, { recursive: true, force: true });
    await fs.rm(stagingRoot, { recursive: true, force: true });
  });

  it("joins a pushed-down scan with a staged file and matches staged results", async () => {
    const source = createScanSource();
    const scanDataset: QueryDataset = {
      name: "orders",
      source,
      sourceName: "pg",
      scan: {
        table: "orders",
        columns: ["person_id", "amount"],
        where: [{ column: "amount", op: ">=", value: 6 }],
      },
    };
    const people: QueryDataset = {
      name: "people",
      source: rake.source("local"),
      sourceName: "local",
      path: "people.csv",
      format: "csv",
    };
    const sql =
      "SELECT p.name, sum(o.amount) AS total FROM people p JOIN orders o ON o.person_id = p.id GROUP BY p.name ORDER BY total DESC, p.name";

    const pushed = await service.query([people, scanDataset], sql);
    const pushedRows = await collect(pushed.rows);
    expect(pushedRows).toEqual([
      { name: "Grace", total: 20 },
      { name: "Ada", total: 10.5 },
    ]);
    expect(pushed.plan.engine).toBe("duckdb");
    expect(pushed.plan.strategy).toBe("staged-scan");
    expect(pushed.plan.datasets).toEqual([
      expect.objectContaining({ name: "people", strategy: "staged-scan" }),
      expect.objectContaining({
        name: "orders",
        strategy: "pushdown",
        format: "jsonl",
        path: "public.orders",
      }),
    ]);
    expect(pushed.plan.datasets[1]?.stagedRecords).toBe(2);
    expect(pushed.plan.notes.some((note) => /mixed dataset strategies/iu.test(note))).toBe(true);
    expect(pushed.plan.notes.some((note) => /Pushdown datasets/iu.test(note))).toBe(true);
    expect(source.inputs).toEqual([
      {
        table: "orders",
        columns: ["person_id", "amount"],
        where: [{ column: "amount", op: ">=", value: 6 }],
      },
    ]);
    expect(await fs.readdir(stagingRoot)).toEqual([]);

    const staged = await service.query(
      [
        people,
        {
          name: "orders",
          source: rake.source("local"),
          sourceName: "local",
          path: "orders-filtered.csv",
          format: "csv",
        },
      ],
      sql,
    );
    expect(await collect(staged.rows)).toEqual(pushedRows);
    expect(staged.plan.datasets.every((dataset) => dataset.strategy === "staged-scan")).toBe(true);
    expect(await fs.readdir(stagingRoot)).toEqual([]);
  });

  it("reports pushdown when every dataset is scanned", async () => {
    const source = createScanSource();
    const result = await service.query(
      [
        {
          name: "orders",
          source,
          scan: {
            table: "orders",
            columns: ["person_id", "amount"],
            where: [{ column: "amount", op: ">", value: 0 }],
          },
        },
      ],
      "SELECT count(*) AS n FROM orders",
    );
    expect(await collect(result.rows)).toEqual([{ n: 4n }]);
    expect(result.plan.strategy).toBe("pushdown");
  });
});
