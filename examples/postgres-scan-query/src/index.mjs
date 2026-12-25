import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { filesystemConnector } from "@rake/connector-filesystem";
import { executePostgres, postgresConnector } from "@rake/connector-postgres";
import { Rake } from "@rake/core";
import { createQueryService } from "@rake/query";
import { createDuckDBQueryEngine } from "@rake/query-duckdb";

const dataRoot = fileURLToPath(new URL("../data", import.meta.url));

function env(name) {
  const value = process.env[name];
  return value === undefined || value.length === 0 ? undefined : value;
}

const postgresEnv = {
  host: env("RAKE_POSTGRES_HOST"),
  database: env("RAKE_POSTGRES_DATABASE"),
  user: env("RAKE_POSTGRES_USER"),
};
const configured = Object.values(postgresEnv).filter((value) => value !== undefined).length;
const required = Object.keys(postgresEnv).length;
if (configured > 0 && configured < required) {
  const missing = Object.entries(postgresEnv)
    .filter(([, value]) => value === undefined)
    .map(([name]) => `RAKE_POSTGRES_${name.toUpperCase()}`);
  throw new Error(
    `Incomplete PostgreSQL configuration: set ${missing.join(", ")} or unset the others for offline mode`,
  );
}
const usePostgres = configured === required;

const password = env("RAKE_POSTGRES_PASSWORD");
const port = env("RAKE_POSTGRES_PORT");
const ssl = env("RAKE_POSTGRES_SSL") === "true";

function postgresConfig() {
  const config = {
    host: postgresEnv.host,
    database: postgresEnv.database,
    user: postgresEnv.user,
    ssl,
  };
  if (port !== undefined) {
    config.port = Number(port);
  }
  if (password !== undefined) {
    config.passwordSecret = "postgres/password";
  }
  return config;
}

const connectors = usePostgres ? [filesystemConnector, postgresConnector] : [filesystemConnector];
const sources = {
  local: { connector: "filesystem", config: { root: dataRoot } },
};
if (usePostgres) {
  sources.warehouse = { connector: "postgres", config: postgresConfig() };
}

const rake = await Rake.create({
  connectors,
  sources,
  ...(password === undefined
    ? {}
    : {
        secrets: {
          get(reference) {
            if (reference === "postgres/password") {
              return password;
            }
            throw new Error(`Unknown secret reference: ${reference}`);
          },
        },
      }),
});

const service = createQueryService({
  engine: () => createDuckDBQueryEngine({ memoryLimit: "256MB" }),
});

const scanTable = usePostgres
  ? `rake_example_orders_${randomUUID().replaceAll("-", "").slice(0, 12)}`
  : undefined;
let createdTable = false;

try {
  if (usePostgres && scanTable !== undefined) {
    const warehouse = rake.source("warehouse");
    await executePostgres(warehouse, {
      sql: `CREATE TABLE ${scanTable} (person_id integer NOT NULL, amount integer NOT NULL)`,
    });
    createdTable = true;
    await executePostgres(warehouse, {
      sql: `INSERT INTO ${scanTable} (person_id, amount) VALUES ($1, $2), ($3, $4), ($5, $6), ($7, $8), ($9, $10)`,
      params: [1, 10, 2, 20, 1, 5, 4, 7, 3, 12],
    });
  }

  console.log(
    usePostgres
      ? "orders source: postgres (caller-described pushed-down scan)"
      : "orders source: local fallback (set RAKE_POSTGRES_HOST, RAKE_POSTGRES_DATABASE, and RAKE_POSTGRES_USER to run a pushed-down PostgreSQL scan)",
  );

  const owners = {
    name: "owners",
    source: rake.source("local"),
    sourceName: "local",
    path: "owners.csv",
    format: "csv",
  };
  const orders =
    usePostgres && scanTable !== undefined
      ? {
          name: "orders",
          source: rake.source("warehouse"),
          sourceName: "warehouse",
          scan: {
            table: scanTable,
            columns: ["person_id", "amount"],
            where: [{ column: "amount", op: ">=", value: 6 }],
          },
        }
      : {
          name: "orders",
          source: rake.source("local"),
          sourceName: "local",
          path: "orders-filtered.csv",
          format: "csv",
        };

  if (usePostgres) {
    console.log("scan descriptor: columns=person_id,amount where=amount >= 6");
  }

  const sql = [
    "SELECT o.owner, sum(p.amount) AS total",
    "FROM owners o",
    "JOIN orders p ON p.person_id = o.id",
    "GROUP BY o.owner",
    "ORDER BY total DESC, o.owner",
  ].join(" ");

  const result = await service.query([owners, orders], sql);
  console.log(`engine: ${result.plan.engine}`);
  for (const dataset of result.plan.datasets) {
    const location = dataset.path ?? "scan";
    console.log(
      `dataset ${dataset.name}: ${dataset.strategy} (${dataset.source}, ${dataset.format ?? "jsonl"}, ${location}, ${dataset.stagedRecords ?? "?"} records)`,
    );
  }
  console.log("");

  for await (const row of result.rows) {
    console.log(`${String(row.owner).padEnd(7)} ${String(row.total)}`);
  }

  console.log("");
  console.log("plan notes:");
  for (const note of result.plan.notes) {
    console.log(`- ${note}`);
  }
} finally {
  await service.close();
  if (createdTable && scanTable !== undefined) {
    try {
      await executePostgres(rake.source("warehouse"), {
        sql: `DROP TABLE IF EXISTS ${scanTable}`,
      });
    } catch (error) {
      console.error(
        `warning: could not drop ${scanTable}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  await rake.close();
}
