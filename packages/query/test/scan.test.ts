import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type InvokeOptions, type OperationInvoker, RakeError } from "@rake/connector-sdk";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createQueryService, type QueryDataset, type ScanDatasetDescriptor } from "../src/index.js";
import { collect, createFakeSource, FakeEngine } from "./helpers.js";

interface ScanSource extends OperationInvoker {
  readonly calls: { operation: string; input: unknown; options: InvokeOptions | undefined }[];
}

function createScanSource(
  rows: readonly unknown[],
  options: {
    readonly error?: unknown;
    readonly hangAfterFirst?: boolean;
  } = {},
): ScanSource {
  const calls: ScanSource["calls"] = [];
  return {
    calls,
    async execute(): Promise<never> {
      throw new RakeError("RAKE_OPERATION_UNSUPPORTED", "execute is not implemented by the fake");
    },
    stream(operation: string, input: unknown, invokeOptions?: InvokeOptions) {
      calls.push({ operation, input, options: invokeOptions });
      return (async function* (): AsyncGenerator<unknown, void, undefined> {
        if (options.error !== undefined) {
          throw options.error;
        }
        let count = 0;
        for (const row of rows) {
          if (invokeOptions?.signal?.aborted === true) {
            throw new RakeError("RAKE_ABORTED", "Fake scan was aborted");
          }
          await Promise.resolve();
          yield row;
          count += 1;
          if (options.hangAfterFirst === true && count === 1) {
            await new Promise<void>((_resolve, reject) => {
              const signal = invokeOptions?.signal;
              if (signal === undefined) {
                return;
              }
              if (signal.aborted) {
                reject(new RakeError("RAKE_ABORTED", "Fake scan was aborted"));
                return;
              }
              signal.addEventListener(
                "abort",
                () => reject(new RakeError("RAKE_ABORTED", "Fake scan was aborted")),
                { once: true },
              );
            });
          }
        }
      })();
    },
  };
}

const DESCRIPTOR: ScanDatasetDescriptor = {
  schema: "public",
  table: "orders",
  columns: ["id", "name"],
  where: [
    { column: "id", op: ">=", value: 2 },
    { column: "name", op: "<>", value: "blocked" },
  ],
  maxRows: 10,
};

function scanDataset(
  name = "orders",
  source: OperationInvoker = createScanSource([{ id: 2, name: "beta" }]),
  overrides: Partial<QueryDataset> = {},
): QueryDataset {
  return {
    name,
    source,
    sourceName: "pg",
    scan: DESCRIPTOR,
    ...overrides,
  };
}

let tempRoot: string;

beforeEach(async () => {
  tempRoot = await mkdtemp(join(tmpdir(), "rake-scan-query-test-"));
});

afterEach(async () => {
  await rm(tempRoot, { recursive: true, force: true });
});

describe("QueryService scan datasets", () => {
  it("invokes connector scan, stages JSON Lines, and reports pushdown strategy", async () => {
    const source = createScanSource([
      {
        id: 2,
        name: "beta",
        at: new Date("2026-01-02T03:04:05.000Z"),
        big: 7n,
        large: 9_007_199_254_740_993n,
        bytes: new Uint8Array([1, 2, 3]),
        missing: undefined,
      },
    ]);
    const engine = new FakeEngine({ rows: [{ name: "beta" }] });
    const service = createQueryService({ engine: () => engine, tempRoot });

    try {
      const result = await service.query(
        [scanDataset("orders", source)],
        "SELECT name FROM orders",
      );
      expect(result.plan.strategy).toBe("pushdown");
      expect(result.plan.datasets[0]).toMatchObject({
        name: "orders",
        source: "pg",
        path: "public.orders",
        format: "jsonl",
        strategy: "pushdown",
        stagedRecords: 1,
      });
      expect(result.plan.datasets[0]?.stagedBytes).toBeGreaterThan(0);
      expect(result.plan.notes.some((note) => note.includes("Pushdown datasets"))).toBe(true);

      expect(source.calls).toHaveLength(1);
      expect(source.calls[0]?.operation).toBe("scan");
      expect(source.calls[0]?.input).toEqual(DESCRIPTOR);
      expect(source.calls[0]?.options?.signal).toBeInstanceOf(AbortSignal);

      expect(engine.registered[0]).toMatchObject({ name: "orders", format: "jsonl" });
      const staged = JSON.parse(
        await readFile(engine.registered[0]?.filePath ?? "", "utf8"),
      ) as Record<string, unknown>;
      expect(staged).toEqual({
        id: 2,
        name: "beta",
        at: "2026-01-02T03:04:05.000Z",
        big: 7,
        large: "9007199254740993",
        bytes: "AQID",
      });

      expect(await collect(result.rows)).toEqual([{ name: "beta" }]);
      expect(engine.dropped).toEqual(["orders"]);
      expect(await readdir(tempRoot)).toEqual([]);
    } finally {
      await service.close();
    }
  });

  it("reports mixed pushdown and staged strategies in one query", async () => {
    const scanSource = createScanSource([{ id: 2, name: "beta" }]);
    const fileSource = createFakeSource({ "extra.csv": "id,note\n2,second\n" });
    const engine = new FakeEngine({ rows: [{ id: 2, name: "beta", note: "second" }] });
    const service = createQueryService({ engine: () => engine, tempRoot });

    try {
      const result = await service.query(
        [
          scanDataset("orders", scanSource),
          {
            name: "extra",
            source: fileSource,
            sourceName: "local",
            path: "extra.csv",
            format: "csv",
          },
        ],
        "SELECT orders.name, extra.note FROM orders JOIN extra USING (id)",
      );

      expect(result.plan.strategy).toBe("staged-scan");
      expect(result.plan.datasets.map((entry) => entry.strategy)).toEqual([
        "pushdown",
        "staged-scan",
      ]);
      expect(result.plan.notes.some((note) => note.includes("mixed dataset strategies"))).toBe(
        true,
      );
      expect(result.plan.notes.some((note) => note.includes("Pushdown datasets"))).toBe(true);
      expect(engine.registered.map((table) => table.format)).toEqual(["jsonl", "csv"]);
      expect(await collect(result.rows)).toEqual([{ id: 2, name: "beta", note: "second" }]);
      expect(await readdir(tempRoot)).toEqual([]);
    } finally {
      await service.close();
    }
  });

  it("rejects malformed scan descriptors before calling the connector", async () => {
    const engine = new FakeEngine();
    const service = createQueryService({ engine: () => engine, tempRoot });

    try {
      const cases: QueryDataset[] = [
        scanDataset("a", createScanSource([]), {
          scan: { table: "" },
        }),
        scanDataset("a", createScanSource([]), {
          scan: { table: "t", extra: true } as unknown as ScanDatasetDescriptor,
        }),
        scanDataset("a", createScanSource([]), {
          scan: { table: "t", columns: [] },
        }),
        scanDataset("a", createScanSource([]), {
          scan: { table: "t", columns: ["id", "id"] },
        }),
        scanDataset("a", createScanSource([]), {
          scan: { table: "t", where: [{ column: "id", op: "LIKE" as never, value: "%x%" }] },
        }),
        scanDataset("a", createScanSource([]), {
          scan: { table: "t", where: [{ column: "id", op: "=", value: null as never }] },
        }),
        scanDataset("a", createScanSource([]), {
          scan: { table: "t", where: [{ column: "id", op: "=", value: Number.NaN }] },
        }),
        scanDataset("a", createScanSource([]), {
          scan: { table: "t", maxRows: 0 },
        }),
        scanDataset("a", createScanSource([]), {
          format: "csv",
        }),
        scanDataset("a", createScanSource([]), {
          path: "t.csv",
        }),
        scanDataset("a", createScanSource([]), {
          csv: { header: true },
        }),
      ];

      for (const [index, dataset] of cases.entries()) {
        await expect(
          service.query([dataset], "SELECT * FROM a"),
          `case ${String(index)}`,
        ).rejects.toMatchObject({ code: "RAKE_QUERY_INVALID" });
      }
      expect(engine.queries).toEqual([]);
    } finally {
      await service.close();
    }
  });

  it("bounds scan records, bytes, and malformed rows", async () => {
    const oversizedRecords = createQueryService({
      engine: () => new FakeEngine(),
      tempRoot,
      limits: { maxStagingRecords: 1 },
    });
    try {
      await expect(
        oversizedRecords.query(
          [scanDataset("orders", createScanSource([{ id: 1 }, { id: 2 }]))],
          "SELECT * FROM orders",
        ),
      ).rejects.toMatchObject({ code: "RAKE_LIMIT_EXCEEDED" });
    } finally {
      await oversizedRecords.close();
    }
    expect(await readdir(tempRoot)).toEqual([]);

    const oversizedBytes = createQueryService({
      engine: () => new FakeEngine(),
      tempRoot,
    });
    try {
      await expect(
        oversizedBytes.query(
          [
            scanDataset("orders", createScanSource([{ id: 1, name: "x".repeat(100) }]), {
              maxBytes: 10,
            }),
          ],
          "SELECT * FROM orders",
        ),
      ).rejects.toMatchObject({ code: "RAKE_LIMIT_EXCEEDED" });
    } finally {
      await oversizedBytes.close();
    }
    expect(await readdir(tempRoot)).toEqual([]);

    const malformed = createQueryService({
      engine: () => new FakeEngine(),
      tempRoot,
    });
    try {
      await expect(
        malformed.query(
          [scanDataset("orders", createScanSource([["not", "an", "object"]]))],
          "SELECT * FROM orders",
        ),
      ).rejects.toMatchObject({ code: "RAKE_STAGING_FAILED" });
      await expect(
        malformed.query(
          [
            scanDataset(
              "orders",
              createScanSource([], { error: new RakeError("RAKE_OPERATION_FAILED", "db down") }),
            ),
          ],
          "SELECT * FROM orders",
        ),
      ).rejects.toMatchObject({ code: "RAKE_OPERATION_FAILED" });
    } finally {
      await malformed.close();
    }
    expect(await readdir(tempRoot)).toEqual([]);
  });

  it("aborts during a scan and cleans up staging", async () => {
    const controller = new AbortController();
    const service = createQueryService({
      engine: () => new FakeEngine(),
      tempRoot,
    });
    try {
      const pending = service.query(
        [scanDataset("orders", createScanSource([{ id: 1 }, { id: 2 }], { hangAfterFirst: true }))],
        "SELECT * FROM orders",
        [],
        { signal: controller.signal },
      );
      await new Promise((resolve) => setTimeout(resolve, 20));
      controller.abort();
      await expect(pending).rejects.toMatchObject({ code: "RAKE_ABORTED" });
    } finally {
      await service.close();
    }
    expect(await readdir(tempRoot)).toEqual([]);
  });
});
