import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  executePostgres,
  inspectPostgresSchema,
  postgresConnector,
  queryPostgres,
  runPostgresTransaction,
  scanPostgres,
} from "@rake/connector-postgres";
import { filesystemConnector } from "@rake/connector-filesystem";
import { Rake, RakeError } from "@rake/core";
import { createQueryService, type QueryDataset } from "@rake/query";
import { createDuckDBQueryEngine } from "@rake/query-duckdb";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

function requireEnv(name: string): string {
  const value = process.env[name];
  if (value === undefined || value.length === 0) {
    throw new Error(`Missing required environment variable ${name}`);
  }
  return value;
}

const enabled =
  process.env.RAKE_POSTGRES_HOST !== undefined &&
  process.env.RAKE_POSTGRES_DATABASE !== undefined &&
  process.env.RAKE_POSTGRES_USER !== undefined;

const describeLive = enabled ? describe : describe.skip;

function liveConfig(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const config: Record<string, unknown> = {
    host: requireEnv("RAKE_POSTGRES_HOST"),
    database: requireEnv("RAKE_POSTGRES_DATABASE"),
    user: requireEnv("RAKE_POSTGRES_USER"),
    port:
      process.env.RAKE_POSTGRES_PORT === undefined ? 5432 : Number(process.env.RAKE_POSTGRES_PORT),
    ...overrides,
  };
  if (process.env.RAKE_POSTGRES_PASSWORD !== undefined) {
    config.password = process.env.RAKE_POSTGRES_PASSWORD;
  }
  if (process.env.RAKE_POSTGRES_SSL === "true") {
    config.ssl = true;
  }
  return config;
}

describeLive("PostgreSQL connector against a live server", () => {
  let rake: Rake | undefined;
  let table: string | undefined;

  beforeAll(async () => {
    table = `rake_it_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    rake = await Rake.create({
      connectors: [postgresConnector],
      sources: {
        pg: { connector: "postgres", config: liveConfig() },
      },
    });

    const source = rake.source("pg");
    await executePostgres(source, {
      sql: `CREATE TABLE ${table} (id integer PRIMARY KEY, name text NOT NULL)`,
    });
    await executePostgres(source, {
      sql: `INSERT INTO ${table} (id, name) VALUES ($1, $2), ($3, $4)`,
      params: [1, "alpha", 2, "beta"],
    });
  });

  afterAll(async () => {
    if (rake !== undefined && table !== undefined) {
      try {
        await executePostgres(rake.source("pg"), { sql: `DROP TABLE IF EXISTS ${table}` });
      } finally {
        await rake.close();
      }
    } else if (rake !== undefined) {
      await rake.close();
    }
  });

  it("reports health and streams parameterized rows", async () => {
    if (rake === undefined || table === undefined) {
      throw new Error("Live PostgreSQL test was not initialized");
    }
    const source = rake.source("pg");
    expect((await source.healthCheck()).status).toBe("healthy");

    const rows: unknown[] = [];
    for await (const row of queryPostgres(source, {
      sql: `SELECT id, name FROM ${table} WHERE id >= $1 ORDER BY id`,
      params: [1],
    })) {
      rows.push(row);
    }
    expect(rows).toEqual([
      { id: 1, name: "alpha" },
      { id: 2, name: "beta" },
    ]);
  });

  it("inspects the created table through pg_catalog", async () => {
    if (rake === undefined || table === undefined) {
      throw new Error("Live PostgreSQL test was not initialized");
    }
    const result = await inspectPostgresSchema(rake.source("pg"), {
      schema: "public",
      table,
    });
    expect(result.schema).toBe("public");
    expect(result.tables).toHaveLength(1);
    const relation = result.tables[0];
    expect(relation?.name).toBe(table);
    expect(relation?.kind).toBe("table");
    expect(relation?.columns.map((column) => column.name)).toEqual(["id", "name"]);
    expect(relation?.columns[0]).toMatchObject({ dataType: "integer", nullable: false });
    expect(relation?.columns[1]).toMatchObject({ dataType: "text", nullable: false });
  });

  it("scans a projection and predicate conjunction matching query results", async () => {
    if (rake === undefined) {
      throw new Error("Live PostgreSQL test was not initialized");
    }
    const source = rake.source("pg");
    const scanTable = `rake_scan_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    try {
      await executePostgres(source, {
        sql: `CREATE TABLE ${scanTable} (id integer PRIMARY KEY, name text NOT NULL, amount integer NOT NULL)`,
      });
      await executePostgres(source, {
        sql: `INSERT INTO ${scanTable} (id, name, amount) VALUES ($1, $2, $3), ($4, $5, $6), ($7, $8, $9)`,
        params: [1, "alpha", 10, 2, "beta", 40, 3, "gamma", 90],
      });

      const scanned: unknown[] = [];
      for await (const row of scanPostgres(source, {
        table: scanTable,
        columns: ["name"],
        where: [
          { column: "id", op: ">=", value: 2 },
          { column: "amount", op: "<", value: 50 },
        ],
        maxRows: 10,
      })) {
        scanned.push(row);
      }
      expect(scanned).toEqual([{ name: "beta" }]);

      const queried: unknown[] = [];
      for await (const row of queryPostgres(source, {
        sql: `SELECT name FROM ${scanTable} WHERE id >= $1 AND amount < $2`,
        params: [2, 50],
      })) {
        queried.push(row);
      }
      expect(scanned).toEqual(queried);

      const allScanned: unknown[] = [];
      for await (const row of scanPostgres(source, { table: scanTable })) {
        allScanned.push(row);
      }
      expect(allScanned).toHaveLength(3);
      expect(allScanned.every((row) => Object.keys(row as object).length === 3)).toBe(true);

      await expect(
        (async () => {
          for await (const row of scanPostgres(source, {
            table: scanTable,
            columns: ["missing"],
          })) {
            void row;
          }
        })(),
      ).rejects.toMatchObject({ code: "RAKE_INVALID_INPUT" });

      await expect(
        (async () => {
          for await (const row of scanPostgres(source, { table: `${scanTable}_missing` })) {
            void row;
          }
        })(),
      ).rejects.toMatchObject({ code: "RAKE_INVALID_INPUT" });
    } finally {
      await executePostgres(source, { sql: `DROP TABLE IF EXISTS ${scanTable}` });
    }
  });

  it("joins a pushed-down PostgreSQL scan with a staged CSV", async () => {
    if (rake === undefined) {
      throw new Error("Live PostgreSQL test was not initialized");
    }
    const scanTable = `rake_scan_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const localRoot = await fs.mkdtemp(path.join(os.tmpdir(), "rake-pg-scan-local-"));
    const stagingRoot = await fs.mkdtemp(path.join(os.tmpdir(), "rake-pg-scan-staging-"));
    let localRake: Rake | undefined;
    let service: ReturnType<typeof createQueryService> | undefined;
    try {
      await executePostgres(rake.source("pg"), {
        sql: `CREATE TABLE ${scanTable} (id integer PRIMARY KEY, team text NOT NULL, amount integer NOT NULL)`,
      });
      await executePostgres(rake.source("pg"), {
        sql: `INSERT INTO ${scanTable} (id, team, amount) VALUES ($1, $2, $3), ($4, $5, $6), ($7, $8, $9), ($10, $11, $12)`,
        params: [1, "platform", 10, 2, "data", 20, 3, "platform", 5, 4, "runtime", 1],
      });
      await fs.writeFile(path.join(localRoot, "owners.csv"), "id,owner\n1,Ada\n2,Grace\n3,Ada\n");
      await fs.writeFile(
        path.join(localRoot, "filtered.csv"),
        "id,team,amount\n1,platform,10\n2,data,20\n3,platform,5\n",
      );

      localRake = await Rake.create({
        connectors: [filesystemConnector],
        sources: { local: { connector: "filesystem", config: { root: localRoot } } },
      });
      service = createQueryService({
        engine: () => createDuckDBQueryEngine({ allowedDirectories: [localRoot, stagingRoot] }),
        tempRoot: stagingRoot,
      });

      const owners: QueryDataset = {
        name: "owners",
        source: localRake.source("local"),
        sourceName: "local",
        path: "owners.csv",
        format: "csv",
      };
      const orders: QueryDataset = {
        name: "orders",
        source: rake.source("pg"),
        sourceName: "pg",
        scan: {
          table: scanTable,
          columns: ["id", "amount"],
          where: [{ column: "amount", op: ">=", value: 5 }],
        },
      };
      const sql =
        "SELECT o.owner, sum(p.amount) AS total FROM owners o JOIN orders p ON p.id = o.id GROUP BY o.owner ORDER BY total DESC, o.owner";

      const pushed = await service.query([owners, orders], sql);
      const pushedRows: unknown[] = [];
      for await (const row of pushed.rows) {
        pushedRows.push(row);
      }
      expect(pushedRows).toEqual([
        { owner: "Grace", total: 20n },
        { owner: "Ada", total: 15n },
      ]);
      expect(pushed.plan.datasets.map((dataset) => dataset.strategy)).toEqual([
        "staged-scan",
        "pushdown",
      ]);
      expect(pushed.plan.datasets[1]?.stagedRecords).toBe(3);
      expect(pushed.plan.notes.some((note) => /mixed dataset strategies/iu.test(note))).toBe(true);

      const staged = await service.query(
        [
          owners,
          {
            name: "orders",
            source: localRake.source("local"),
            sourceName: "local",
            path: "filtered.csv",
            format: "csv",
          },
        ],
        sql,
      );
      const stagedRows: unknown[] = [];
      for await (const row of staged.rows) {
        stagedRows.push(row);
      }
      expect(stagedRows).toEqual(pushedRows);
      expect(await fs.readdir(stagingRoot)).toEqual([]);
    } finally {
      await service?.close();
      await localRake?.close();
      await executePostgres(rake.source("pg"), {
        sql: `DROP TABLE IF EXISTS ${scanTable}`,
      }).catch(() => undefined);
      await fs.rm(localRoot, { recursive: true, force: true });
      await fs.rm(stagingRoot, { recursive: true, force: true });
    }
  });

  it("commits a transaction and rolls back a failing one", async () => {
    if (rake === undefined || table === undefined) {
      throw new Error("Live PostgreSQL test was not initialized");
    }
    const source = rake.source("pg");

    const result = await runPostgresTransaction(source, {
      statements: [
        {
          sql: `INSERT INTO ${table} (id, name) VALUES ($1, $2)`,
          params: [3, "gamma"],
        },
      ],
      readOnly: false,
    });
    expect(result.statements).toEqual([{ command: "INSERT", rowCount: 1 }]);

    await expect(
      runPostgresTransaction(source, {
        statements: [
          {
            sql: `INSERT INTO ${table} (id, name) VALUES ($1, $2)`,
            params: [4, "delta"],
          },
          {
            sql: `INSERT INTO ${table} (id, name) VALUES ($1, $2)`,
            params: [1, "duplicate"],
          },
        ],
      }),
    ).rejects.toMatchObject({ code: "RAKE_OPERATION_FAILED" });

    const rows: unknown[] = [];
    for await (const row of queryPostgres(source, {
      sql: `SELECT id FROM ${table} ORDER BY id`,
    })) {
      rows.push(row);
    }
    expect(rows).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);
  });

  it("recovers after the server terminates a streaming connection", async () => {
    if (rake === undefined) {
      throw new Error("Live PostgreSQL test was not initialized");
    }
    const admin = await Rake.create({
      connectors: [postgresConnector],
      sources: {
        admin: { connector: "postgres", config: liveConfig() },
      },
    });

    try {
      const source = rake.source("pg");
      const iterator = queryPostgres(source, {
        sql: "SELECT pg_backend_pid() AS pid, g AS id FROM generate_series(1, 10000000) AS g",
      })[Symbol.asyncIterator]();

      try {
        const first = await iterator.next();
        if (first.done === true) {
          throw new Error("Expected the streaming query to return a row");
        }
        const pid = first.value.pid;
        if (typeof pid !== "number") {
          throw new Error("Expected pg_backend_pid() to be a number");
        }

        await executePostgres(admin.source("admin"), {
          sql: "SELECT pg_terminate_backend($1)",
          params: [pid],
        });

        let failure: unknown;
        for (let index = 0; index < 5000; index += 1) {
          try {
            const next = await iterator.next();
            if (next.done === true) {
              break;
            }
          } catch (error) {
            failure = error;
            break;
          }
        }
        expect(failure).toMatchObject({ code: "RAKE_OPERATION_FAILED" });
      } finally {
        try {
          await iterator.return?.();
        } catch {
          // The streaming backend was terminated, so cleanup may fail.
        }
      }

      const rows: unknown[] = [];
      for await (const row of queryPostgres(source, { sql: "SELECT 1 AS ok" })) {
        rows.push(row);
      }
      expect(rows).toEqual([{ ok: 1 }]);
    } finally {
      await admin.close();
    }
  });

  it("aborts a streaming query and keeps the pool usable", async () => {
    if (rake === undefined) {
      throw new Error("Live PostgreSQL test was not initialized");
    }
    const source = rake.source("pg");
    const controller = new AbortController();
    const iterator = queryPostgres(
      source,
      { sql: "SELECT g AS id FROM generate_series(1, 10000000) AS g" },
      { signal: controller.signal },
    )[Symbol.asyncIterator]();

    const first = await iterator.next();
    expect(first.done).toBe(false);
    controller.abort();
    await expect(iterator.next()).rejects.toMatchObject({ code: "RAKE_ABORTED" });

    const rows: unknown[] = [];
    for await (const row of queryPostgres(source, { sql: "SELECT 1 AS ok" })) {
      rows.push(row);
    }
    expect(rows).toEqual([{ ok: 1 }]);
  });

  it("times out a stalled streamed query and keeps the pool usable", async () => {
    const timeouts = await Rake.create({
      connectors: [postgresConnector],
      sources: {
        pg: {
          connector: "postgres",
          config: liveConfig({ statementTimeoutMs: 250 }),
        },
      },
    });
    try {
      await expect(
        (async () => {
          for await (const row of queryPostgres(timeouts.source("pg"), {
            sql: "SELECT pg_sleep(2)",
          })) {
            void row;
          }
        })(),
      ).rejects.toMatchObject({ code: "RAKE_TIMEOUT" });

      const rows: unknown[] = [];
      for await (const row of queryPostgres(timeouts.source("pg"), {
        sql: "SELECT 1 AS ok",
      })) {
        rows.push(row);
      }
      expect(rows).toEqual([{ ok: 1 }]);
    } finally {
      await timeouts.close();
    }
  });

  it("releases the connection when a consumer stops early", async () => {
    if (rake === undefined) {
      throw new Error("Live PostgreSQL test was not initialized");
    }
    const source = rake.source("pg");
    for await (const row of queryPostgres(source, {
      sql: "SELECT g AS id FROM generate_series(1, 10000000) AS g",
    })) {
      expect(row).toEqual({ id: 1 });
      break;
    }

    const rows: unknown[] = [];
    for await (const row of queryPostgres(source, { sql: "SELECT 1 AS ok" })) {
      rows.push(row);
    }
    expect(rows).toEqual([{ ok: 1 }]);
  });

  it("surfaces invalid input without executing it", async () => {
    if (rake === undefined) {
      throw new Error("Live PostgreSQL test was not initialized");
    }
    await expect(rake.source("pg").execute("execute", { sql: "" })).rejects.toBeInstanceOf(
      RakeError,
    );
  });
});
