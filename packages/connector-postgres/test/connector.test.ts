import {
  type ConnectorInstance,
  type OperationContext,
  RakeError,
  runConnectorConformance,
} from "@rake/connector-sdk";
import { describe, expect, it } from "vitest";
import { createPostgresConnector } from "../src/connector.js";
import type { PostgresRow, QueryInput } from "../src/operations.js";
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

async function collect(stream: AsyncIterable<unknown>): Promise<PostgresRow[]> {
  const rows: PostgresRow[] = [];
  for await (const row of stream) {
    rows.push(row as PostgresRow);
  }
  return rows;
}

function callStream(
  instance: ConnectorInstance,
  operation: string,
  input: unknown,
  context: OperationContext,
): AsyncIterable<unknown> {
  const stream = instance.stream;
  if (stream === undefined) {
    throw new Error("connector has no streaming implementation");
  }
  return stream.call(instance, operation, input, context);
}

function query(
  instance: ConnectorInstance,
  context: OperationContext,
  input: QueryInput,
): AsyncIterable<unknown> {
  return callStream(instance, "query", input, context);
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

describe("PostgreSQL connector", () => {
  it("passes the connector conformance kit", async () => {
    const handle = createFakeTransportFactory({ rows: [{ id: 1 }] });
    const report = await runConnectorConformance(createPostgresConnector(handle.factory), {
      createConfig: () => makeConfig(),
      invalidConfigs: [
        {},
        { host: "db", database: "app" },
        {
          host: "db",
          database: "app",
          user: "rake",
          password: "inline",
          passwordSecret: "pg/password",
        },
        { host: "db", database: "app", user: "rake", port: 0 },
      ],
      exercise: async (instance) => {
        const context = makeContext();
        const rows = await collect(query(instance, context, { sql: "SELECT 1" }));
        expect(rows).toEqual([{ id: 1 }]);
        await instance.execute("execute", { sql: "INSERT INTO t VALUES (1)" }, context);
      },
    });
    expect(report.passed, JSON.stringify(report.checks)).toBe(true);
  });

  it("resolves the password from a secret reference and never logs it", async () => {
    const context = makeContext({ secrets: { "pg/password": "s3cret-value" } });
    const { handle, context: used } = await setup(
      {},
      { password: undefined, passwordSecret: "pg/password" },
      context,
    );
    const transport = firstTransport(handle);
    expect(transport.options.password).toBe("s3cret-value");
    expect(JSON.stringify(used.logs)).not.toContain("s3cret-value");
  });

  it("forwards an inline password and supports no password at all", async () => {
    const inline = await setup({}, { password: "inline-value" });
    expect(firstTransport(inline.handle).options.password).toBe("inline-value");

    const trust = await setup({}, { password: undefined });
    expect(firstTransport(trust.handle).options.password).toBeUndefined();
  });

  it("fails closed when the password secret is missing or empty", async () => {
    const missing = createFakeTransportFactory();
    const factory = createPostgresConnector(missing.factory);
    const context = makeContext();
    const instance = await factory.create(
      makeConfig({ password: undefined, passwordSecret: "pg/password" }),
      context,
    );
    await expectCode(() => instance.connect(context), "RAKE_CONFIG_INVALID");

    const emptyContext = makeContext({ secrets: { "pg/password": "" } });
    const empty = await factory.create(
      makeConfig({ password: undefined, passwordSecret: "pg/password" }),
      emptyContext,
    );
    await expectCode(() => empty.connect(emptyContext), "RAKE_CONFIG_INVALID");
  });

  it("wraps an unexpected secret-provider failure", async () => {
    const handle = createFakeTransportFactory();
    const factory = createPostgresConnector(handle.factory);
    const base = makeContext();
    const context: TestContext = {
      ...base,
      secrets: {
        get(): never {
          throw new Error("vault unavailable");
        },
      },
    };
    const instance = await factory.create(
      makeConfig({ password: undefined, passwordSecret: "pg/password" }),
      context,
    );
    await expectCode(() => instance.connect(context), "RAKE_CONFIG_INVALID");
  });

  it("closes the transport when connect fails", async () => {
    const handle = createFakeTransportFactory({
      connectError: new RakeError("RAKE_CONNECTION_FAILED", "unreachable"),
    });
    const factory = createPostgresConnector(handle.factory);
    const context = makeContext();
    const instance = await factory.create(makeConfig(), context);
    await expectCode(() => instance.connect(context), "RAKE_CONNECTION_FAILED");
    expect(firstTransport(handle).closeCount).toBe(1);
    const health = await instance.healthCheck(context);
    expect(health.status).toBe("unhealthy");
  });

  it("streams rows with the bound values and row limit", async () => {
    const rows = [{ id: 1 }, { id: 2 }, { id: 3 }];
    const { handle, instance, context } = await setup({ rows });
    const streamed = await collect(
      query(instance, context, {
        sql: "SELECT * FROM t WHERE id > $1",
        params: [0],
      }),
    );
    expect(streamed).toEqual(rows);
    expect(firstTransport(handle).queryCalls[0]?.values).toEqual([0]);
  });

  it("enforces the configured, per-call, and context row limits", async () => {
    const rows = [{ id: 1 }, { id: 2 }, { id: 3 }];
    const configured = await setup({ rows }, { maxRows: 2 });
    await expectCode(
      () => collect(query(configured.instance, configured.context, { sql: "SELECT * FROM t" })),
      "RAKE_LIMIT_EXCEEDED",
    );

    const perCall = await setup({ rows });
    await expectCode(
      () =>
        collect(query(perCall.instance, perCall.context, { sql: "SELECT * FROM t", maxRows: 1 })),
      "RAKE_LIMIT_EXCEEDED",
    );

    const contextLimit = await setup({ rows }, {}, makeContext({ maxRecords: 1 }));
    await expectCode(
      () => collect(query(contextLimit.instance, contextLimit.context, { sql: "SELECT * FROM t" })),
      "RAKE_LIMIT_EXCEEDED",
    );
  });

  it("rejects a per-call maxRows above the connector limit", async () => {
    const { instance, context } = await setup({}, { maxRows: 5 });
    await expectCode(
      () => collect(query(instance, context, { sql: "SELECT * FROM t", maxRows: 6 })),
      "RAKE_INVALID_INPUT",
    );
  });

  it("finishes the underlying query when the consumer breaks early", async () => {
    const rows = [{ id: 1 }, { id: 2 }, { id: 3 }];
    const { handle, instance, context } = await setup({ rows });
    const stream = query(instance, context, { sql: "SELECT * FROM t" });
    for await (const row of stream) {
      expect(row).toEqual({ id: 1 });
      break;
    }
    expect(firstTransport(handle).queryFinished).toBe(1);
  });

  it("aborts a streamed query when the signal is aborted", async () => {
    const controller = new AbortController();
    const rows = [{ id: 1 }, { id: 2 }, { id: 3 }];
    const context = makeContext({ signal: controller.signal });
    const { instance } = await setup({ rows }, {}, context);
    const iterator = query(instance, context, { sql: "SELECT * FROM t" })[Symbol.asyncIterator]();

    const first = await iterator.next();
    expect(first.done).toBe(false);
    controller.abort();
    await expect(iterator.next()).rejects.toMatchObject({ code: "RAKE_ABORTED" });
  });

  it("propagates query failures and parses inputs before touching the transport", async () => {
    const failure = new RakeError("RAKE_OPERATION_FAILED", "driver failure");
    const { handle, instance, context } = await setup({ queryError: failure });
    await expectCode(
      () => collect(query(instance, context, { sql: "SELECT * FROM t" })),
      "RAKE_OPERATION_FAILED",
    );

    await expectCode(() => collect(query(instance, context, { sql: "" })), "RAKE_INVALID_INPUT");

    expect(firstTransport(handle).queryCalls).toHaveLength(1);
  });

  it("executes a statement and enforces maxExecuteRows", async () => {
    const { handle, instance, context } = await setup(
      { executeResult: { command: "UPDATE", rowCount: 2 } },
      { maxExecuteRows: 1 },
    );
    await expectCode(
      () => instance.execute("execute", { sql: "UPDATE t SET a = $1", params: [1] }, context),
      "RAKE_LIMIT_EXCEEDED",
    );
    expect(firstTransport(handle).executeCalls[0]?.values).toEqual([1]);
  });

  it("runs bounded statements inside one transaction with transaction options", async () => {
    const { handle, instance, context } = await setup({
      transactionResult: {
        statements: [
          { command: "INSERT", rowCount: 1 },
          { command: "UPDATE", rowCount: 2 },
        ],
      },
    });
    const result = await instance.execute(
      "transaction",
      {
        statements: [
          { sql: "INSERT INTO t VALUES ($1)", params: [1] },
          { sql: "UPDATE t SET a = $1", params: [2] },
        ],
        isolationLevel: "serializable",
        readOnly: true,
      },
      context,
    );
    expect(result).toEqual({
      statements: [
        { command: "INSERT", rowCount: 1 },
        { command: "UPDATE", rowCount: 2 },
      ],
    });
    const call = firstTransport(handle).transactionCalls[0];
    expect(call?.isolationLevel).toBe("serializable");
    expect(call?.readOnly).toBe(true);
    expect(call?.maxRowsPerStatement).toBe(10_000);
    expect(call?.statements.map((statement) => statement.values)).toEqual([[1], [2]]);
  });

  it("propagates transaction failures", async () => {
    const { instance, context } = await setup({
      transactionError: new RakeError("RAKE_OPERATION_FAILED", "rollback"),
    });
    await expectCode(
      () =>
        instance.execute(
          "transaction",
          { statements: [{ sql: "INSERT INTO t VALUES (1)" }] },
          context,
        ),
      "RAKE_OPERATION_FAILED",
    );
  });

  it("reports health and closes idempotently", async () => {
    const { handle, instance, context } = await setup();
    expect(await instance.healthCheck(context)).toMatchObject({
      status: "healthy",
      details: { host: "db.example.test", database: "app" },
    });
    const transport = firstTransport(handle);
    await instance.close();
    await instance.close();
    expect(transport.closeCount).toBe(1);
    expect((await instance.healthCheck(context)).status).toBe("unhealthy");
  });

  it("reports an unhealthy health check without throwing", async () => {
    const { instance, context } = await setup({
      healthError: new RakeError("RAKE_OPERATION_FAILED", "server gone"),
    });
    const health = await instance.healthCheck(context);
    expect(health.status).toBe("unhealthy");
    expect(health.details?.code).toBe("RAKE_OPERATION_FAILED");
  });

  it("inspects relations and columns through pg_catalog", async () => {
    const { handle, instance, context } = await setup({
      rows: [
        {
          schema_name: "public",
          table_name: "orders",
          relation_kind: "r",
          column_name: "id",
          data_type: "integer",
          is_nullable: false,
          ordinal_position: 1,
          column_default: "nextval('orders_id_seq'::regclass)",
        },
        {
          schema_name: "public",
          table_name: "orders",
          relation_kind: "r",
          column_name: "note",
          data_type: "text",
          is_nullable: true,
          ordinal_position: 2,
          column_default: null,
        },
        {
          schema_name: "public",
          table_name: "orders_view",
          relation_kind: "v",
          column_name: "id",
          data_type: "integer",
          is_nullable: true,
          ordinal_position: 1,
          column_default: null,
        },
      ],
    });

    const result = await instance.execute("schema", { schema: "public", table: "orders" }, context);
    expect(result).toEqual({
      schema: "public",
      tables: [
        {
          schema: "public",
          name: "orders",
          kind: "table",
          columns: [
            {
              name: "id",
              dataType: "integer",
              nullable: false,
              ordinalPosition: 1,
              default: "nextval('orders_id_seq'::regclass)",
            },
            {
              name: "note",
              dataType: "text",
              nullable: true,
              ordinalPosition: 2,
              default: undefined,
            },
          ],
        },
        {
          schema: "public",
          name: "orders_view",
          kind: "view",
          columns: [
            {
              name: "id",
              dataType: "integer",
              nullable: true,
              ordinalPosition: 1,
              default: undefined,
            },
          ],
        },
      ],
    });

    const call = firstTransport(handle).queryCalls[0];
    expect(call?.values).toEqual(["public", "orders", 10_001]);
    expect(call?.text).toContain("pg_catalog");
  });

  it("bounds schema introspection columns and rejects malformed rows", async () => {
    const tooMany = Array.from({ length: 10_001 }, (_, index) => ({
      schema_name: "public",
      table_name: "wide",
      relation_kind: "r",
      column_name: `c${String(index)}`,
      data_type: "text",
      is_nullable: true,
      ordinal_position: index + 1,
      column_default: null,
    }));
    const limited = await setup({ rows: tooMany });
    await expectCode(
      () => limited.instance.execute("schema", {}, limited.context),
      "RAKE_LIMIT_EXCEEDED",
    );

    const malformed = await setup({
      rows: [
        {
          schema_name: "public",
          table_name: "orders",
          relation_kind: "r",
          column_name: "id",
          data_type: "integer",
          is_nullable: false,
          ordinal_position: 1,
        },
      ],
    });
    await expectCode(
      () => malformed.instance.execute("schema", {}, malformed.context),
      "RAKE_OPERATION_FAILED",
    );
  });

  it("aborts a schema introspection", async () => {
    const controller = new AbortController();
    const context = makeContext({ signal: controller.signal });
    const { instance } = await setup(
      {
        rows: [
          {
            schema_name: "public",
            table_name: "orders",
            relation_kind: "r",
            column_name: "id",
            data_type: "integer",
            is_nullable: false,
            ordinal_position: 1,
            column_default: null,
          },
        ],
      },
      {},
      context,
    );
    controller.abort();
    await expectCode(() => instance.execute("schema", {}, context), "RAKE_ABORTED");
  });

  it("rejects unsupported operations", async () => {
    const { instance, context } = await setup();
    await expectCode(() => instance.execute("delete", {}, context), "RAKE_OPERATION_UNSUPPORTED");
    await expectCode(
      () => collect(callStream(instance, "list", {}, context)),
      "RAKE_OPERATION_UNSUPPORTED",
    );
  });
});
