import { type ConnectorInstance, type OperationContext, RakeError } from "@rake/connector-sdk";
import { describe, expect, it } from "vitest";
import { createPostgresConnector } from "../src/connector.js";
import {
  buildScanQuery,
  MAX_SCAN_COLUMNS,
  MAX_SCAN_PREDICATES,
  parseScanColumnRow,
  SCAN_COLUMNS_SQL,
  scanInputSchema,
} from "../src/scan.js";
import {
  createFakeTransportFactory,
  expectCode,
  type FakeTransportFactoryHandle,
  type FakeTransportOptions,
  makeConfig,
  makeContext,
  type TestContext,
} from "./helpers.js";

function firstTransport(handle: FakeTransportFactoryHandle) {
  const transport = handle.transports[0];
  if (transport === undefined) {
    throw new Error("no transport was created");
  }
  return transport;
}

function callScan(
  instance: ConnectorInstance,
  input: unknown,
  context: OperationContext,
): AsyncIterable<unknown> {
  const stream = instance.stream;
  if (stream === undefined) {
    throw new Error("connector has no streaming implementation");
  }
  return stream.call(instance, "scan", input, context);
}

async function collect(stream: AsyncIterable<unknown>): Promise<unknown[]> {
  const rows: unknown[] = [];
  for await (const row of stream) {
    rows.push(row);
  }
  return rows;
}

interface Setup {
  readonly handle: FakeTransportFactoryHandle;
  readonly instance: ConnectorInstance;
  readonly context: TestContext;
}

async function setup(
  fake: FakeTransportOptions = {},
  configOverrides: Record<string, unknown> = {},
  context: TestContext = makeContext(),
): Promise<Setup> {
  const handle = createFakeTransportFactory(fake);
  const factory = createPostgresConnector(handle.factory);
  const instance = await factory.create(makeConfig(configOverrides), context);
  await instance.connect(context);
  return { handle, instance, context };
}

describe("PostgreSQL scan descriptors", () => {
  it("applies defaults and accepts a bounded projection and conjunction", () => {
    const parsed = scanInputSchema.parse({
      table: "orders",
      columns: ["id", "total"],
      where: [
        { column: "id", op: ">=", value: 10 },
        { column: "total", op: "<", value: 100.5 },
      ],
      maxRows: 5,
    });
    expect(parsed).toEqual({
      schema: "public",
      table: "orders",
      columns: ["id", "total"],
      where: [
        { column: "id", op: ">=", value: 10 },
        { column: "total", op: "<", value: 100.5 },
      ],
      maxRows: 5,
    });
  });

  it("rejects invalid identifiers, duplicate columns, and empty projections", () => {
    expect(() => scanInputSchema.parse({ table: "" })).toThrow();
    expect(() => scanInputSchema.parse({ table: "x".repeat(64) })).toThrow();
    expect(() => scanInputSchema.parse({ table: "bad\u0001name" })).toThrow();
    expect(() => scanInputSchema.parse({ table: "t", columns: [] })).toThrow();
    expect(() => scanInputSchema.parse({ table: "t", columns: ["a", "a"] })).toThrow();
    expect(() =>
      scanInputSchema.parse({
        table: "t",
        columns: Array.from({ length: MAX_SCAN_COLUMNS + 1 }, (_, index) => `c${String(index)}`),
      }),
    ).toThrow();
  });

  it("allows predicates on unprojected columns and validates simple literals", () => {
    expect(
      scanInputSchema.parse({
        table: "t",
        columns: ["id"],
        where: [{ column: "name", op: "=", value: "x" }],
      }).where,
    ).toEqual([{ column: "name", op: "=", value: "x" }]);
    expect(() =>
      scanInputSchema.parse({ table: "t", where: [{ column: "id", op: "LIKE", value: "%x%" }] }),
    ).toThrow();
    expect(() =>
      scanInputSchema.parse({ table: "t", where: [{ column: "id", op: "=", value: null }] }),
    ).toThrow();
    expect(() =>
      scanInputSchema.parse({
        table: "t",
        where: [{ column: "id", op: "=", value: Number.NaN }],
      }),
    ).toThrow();
    expect(() =>
      scanInputSchema.parse({
        table: "t",
        where: Array.from({ length: MAX_SCAN_PREDICATES + 1 }, () => ({
          column: "id",
          op: "=",
          value: 1,
        })),
      }),
    ).toThrow();
    expect(() => scanInputSchema.parse({ table: "t", extra: true })).toThrow();
  });

  it("validates catalog column rows", () => {
    expect(parseScanColumnRow({ column_name: "id" })).toBe("id");
    expect(() => parseScanColumnRow({ column_name: 1 })).toThrowError(/unexpected row/u);
    expect(() => parseScanColumnRow({ column_name: "id", extra: true })).toThrowError(
      /unexpected row/u,
    );
  });

  it("builds quoted SQL with bound predicate values and an overflow limit", () => {
    const input = scanInputSchema.parse({
      schema: 'app"data',
      table: "orders",
      columns: ["id", 'weird"column'],
      where: [
        { column: "id", op: ">=", value: 10 },
        { column: 'weird"column', op: "<>", value: "ignored" },
      ],
    });
    const query = buildScanQuery(input, ["id", 'weird"column', "unselected"], 24);
    expect(query.text).toBe(
      'SELECT "id", "weird""column" FROM "app""data"."orders" WHERE "id" >= $1 AND "weird""column" <> $2 LIMIT $3',
    );
    expect(query.values).toEqual([10, "ignored", 25]);
  });

  it("selects every current column when no projection is given", () => {
    const input = scanInputSchema.parse({ table: "t" });
    expect(buildScanQuery(input, ["a", "b"], 1)).toEqual({
      text: 'SELECT "a", "b" FROM "public"."t" LIMIT $1',
      values: [2],
    });
  });

  it("rejects unknown projected or predicate columns", () => {
    const projected = scanInputSchema.parse({ table: "t", columns: ["missing"] });
    expect(() => buildScanQuery(projected, ["id"], 1)).toThrowError(/unknown column/u);

    const predicate = scanInputSchema.parse({
      table: "t",
      where: [{ column: "missing", op: "=", value: 1 }],
    });
    expect(() => buildScanQuery(predicate, ["id"], 1)).toThrowError(/unknown column/u);
  });
});

describe("PostgreSQL scan operation", () => {
  it("advertises dataset.scan and a streaming scan operation", () => {
    const factory = createPostgresConnector();
    expect(factory.manifest.capabilities).toContain("dataset.scan");
    const operation = factory.manifest.operations.find((entry) => entry.name === "scan");
    expect(operation).toMatchObject({
      streaming: true,
      requiredCapabilities: ["dataset.scan"],
    });
  });

  it("discovers columns, then streams the projection with bound predicates", async () => {
    const rows = [{ name: "alpha" }, { name: "beta" }];
    const { handle, instance, context } = await setup({
      rows,
      scanColumns: ["id", "name", "total"],
    });

    const streamed = await collect(
      callScan(instance, { table: "orders", columns: ["name"], maxRows: 10 }, context),
    );
    expect(streamed).toEqual(rows);

    const calls = firstTransport(handle).queryCalls;
    expect(calls).toHaveLength(2);
    expect(calls[0]?.text).toBe(SCAN_COLUMNS_SQL);
    expect(calls[0]?.values).toEqual(["public", "orders", MAX_SCAN_COLUMNS + 1]);
    expect(calls[1]?.text).toBe('SELECT "name" FROM "public"."orders" LIMIT $1');
    expect(calls[1]?.values).toEqual([11]);
  });

  it("binds predicate values and never interpolates them into SQL", async () => {
    const { handle, instance, context } = await setup({
      rows: [{ id: 1, name: "alpha" }],
      scanColumns: ["id", "name"],
    });

    await collect(
      callScan(
        instance,
        {
          table: "orders",
          columns: ["id", "name"],
          where: [
            { column: "id", op: ">=", value: 1 },
            { column: "name", op: "<>", value: "x'); DROP TABLE orders; --" },
          ],
        },
        context,
      ),
    );

    const scan = firstTransport(handle).queryCalls[1];
    expect(scan?.text).toBe(
      'SELECT "id", "name" FROM "public"."orders" WHERE "id" >= $1 AND "name" <> $2 LIMIT $3',
    );
    expect(scan?.text).not.toContain("DROP TABLE");
    expect(scan?.values).toEqual([1, "x'); DROP TABLE orders; --", 100_001]);
  });

  it("enforces connector, per-call, and context row limits", async () => {
    const rows = [{ id: 1 }, { id: 2 }, { id: 3 }];

    const configured = await setup({ rows, scanColumns: ["id"] }, { maxRows: 2 });
    await expectCode(
      () => collect(callScan(configured.instance, { table: "t" }, configured.context)),
      "RAKE_LIMIT_EXCEEDED",
    );

    const contextLimit = await setup(
      { rows, scanColumns: ["id"] },
      {},
      makeContext({ maxRecords: 1 }),
    );
    await expectCode(
      () => collect(callScan(contextLimit.instance, { table: "t" }, contextLimit.context)),
      "RAKE_LIMIT_EXCEEDED",
    );

    const perCall = await setup({ rows, scanColumns: ["id"] }, { maxRows: 5 });
    await expectCode(
      () => collect(callScan(perCall.instance, { table: "t", maxRows: 6 }, perCall.context)),
      "RAKE_INVALID_INPUT",
    );
  });

  it("rejects an unknown relation or column before scanning", async () => {
    const unknownRelation = await setup({ rows: [], scanColumns: [] });
    await expectCode(
      () =>
        collect(callScan(unknownRelation.instance, { table: "missing" }, unknownRelation.context)),
      "RAKE_INVALID_INPUT",
    );

    const unknownColumn = await setup({ rows: [], scanColumns: ["id"] });
    await expectCode(
      () =>
        collect(
          callScan(
            unknownColumn.instance,
            { table: "t", columns: ["name"] },
            unknownColumn.context,
          ),
        ),
      "RAKE_INVALID_INPUT",
    );
    expect(firstTransport(unknownColumn.handle).queryCalls).toHaveLength(1);
  });

  it("rejects malformed descriptors before touching the transport", async () => {
    const { handle, instance, context } = await setup({ scanColumns: ["id"] });
    await expectCode(
      () => collect(callScan(instance, { table: "t", columns: [] }, context)),
      "RAKE_INVALID_INPUT",
    );
    expect(firstTransport(handle).queryCalls).toHaveLength(0);
  });

  it("aborts during column discovery and during row streaming", async () => {
    const discoveryController = new AbortController();
    const discoveryContext = makeContext({ signal: discoveryController.signal });
    const discovery = await setup({ rows: [], scanColumns: ["id", "name"] }, {}, discoveryContext);
    const discoveryStream = callScan(discovery.instance, { table: "t" }, discoveryContext)[
      Symbol.asyncIterator
    ]();
    discoveryController.abort();
    await expect(discoveryStream.next()).rejects.toMatchObject({ code: "RAKE_ABORTED" });

    const rowsController = new AbortController();
    const rowsContext = makeContext({ signal: rowsController.signal });
    const rows = await setup(
      { rows: [{ id: 1 }, { id: 2 }], scanColumns: ["id"] },
      {},
      rowsContext,
    );
    const iterator = callScan(rows.instance, { table: "t" }, rowsContext)[Symbol.asyncIterator]();
    expect(await iterator.next()).toEqual({ done: false, value: { id: 1 } });
    rowsController.abort();
    await expect(iterator.next()).rejects.toMatchObject({ code: "RAKE_ABORTED" });
  });

  it("propagates scan failures as typed errors", async () => {
    const failure = new RakeError("RAKE_OPERATION_FAILED", "scan failed");
    const { instance, context } = await setup({ queryError: failure, scanColumns: ["id"] });
    await expectCode(
      () => collect(callScan(instance, { table: "t" }, context)),
      "RAKE_OPERATION_FAILED",
    );
  });
});
