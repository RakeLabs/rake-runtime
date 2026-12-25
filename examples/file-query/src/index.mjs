import { fileURLToPath } from "node:url";
import { filesystemConnector } from "@rake/connector-filesystem";
import { createSftpConnector } from "@rake/connector-sftp";
import { Rake } from "@rake/core";
import { createQueryService } from "@rake/query";
import { createDuckDBQueryEngine } from "@rake/query-duckdb";

const dataRoot = fileURLToPath(new URL("../data", import.meta.url));

const sftp = {
  host: process.env.RAKE_SFTP_HOST,
  port: process.env.RAKE_SFTP_PORT,
  username: process.env.RAKE_SFTP_USERNAME,
  root: process.env.RAKE_SFTP_ROOT,
  password: process.env.RAKE_SFTP_PASSWORD,
  hostKey: process.env.RAKE_SFTP_HOST_KEY,
};

const useSftp = Boolean(sftp.host && sftp.username && sftp.root && sftp.password && sftp.hostKey);

const connectors = useSftp ? [filesystemConnector, createSftpConnector()] : [filesystemConnector];

const rake = await Rake.create({
  connectors,
  sources: {
    people: { connector: "filesystem", config: { root: dataRoot } },
    orders: useSftp
      ? {
          connector: "sftp",
          config: {
            host: sftp.host,
            port: sftp.port === undefined ? undefined : Number(sftp.port),
            username: sftp.username,
            root: sftp.root,
            // Inline credentials are supported for examples. Prefer
            // passwordSecret in applications so the value stays out of config.
            password: sftp.password,
            hostKeyFingerprints: [sftp.hostKey],
          },
        }
      : { connector: "filesystem", config: { root: dataRoot } },
  },
});

const service = createQueryService({
  engine: () => createDuckDBQueryEngine({ memoryLimit: "256MB" }),
});

try {
  console.log(
    useSftp
      ? "orders source: sftp"
      : "orders source: local (set RAKE_SFTP_* to query a real SFTP server)",
  );

  const datasets = [
    {
      name: "people",
      source: rake.source("people"),
      sourceName: "local",
      path: "people.csv",
      format: "csv",
    },
    {
      name: "orders",
      source: rake.source("orders"),
      sourceName: useSftp ? "sftp" : "local",
      path: "orders.jsonl",
      format: "jsonl",
    },
  ];

  const sql = [
    "SELECT p.team, p.name, sum(o.amount) AS total",
    "FROM people p",
    "JOIN orders o ON o.person_id = p.id",
    "WHERE o.amount >= ?",
    "GROUP BY p.team, p.name",
    "ORDER BY total DESC, p.name",
  ].join(" ");

  const result = await service.query(datasets, sql, [6]);
  console.log(`engine: ${result.plan.engine}`);
  console.log(`strategy: ${result.plan.strategy}`);
  for (const dataset of result.plan.datasets) {
    console.log(
      `staged ${dataset.name}: ${dataset.source} ${dataset.format}, ` +
        `${dataset.stagedRecords ?? "?"} lines, ${dataset.stagedBytes} bytes`,
    );
  }
  console.log("");

  const rows = [];
  for await (const row of result.rows) {
    rows.push(row);
  }
  for (const row of rows) {
    console.log(`${String(row.team).padEnd(9)} ${String(row.name).padEnd(7)} ${String(row.total)}`);
  }

  const explained = await service.explain(datasets, sql, [6]);
  console.log("");
  console.log("engine plan (first lines):");
  console.log(explained.enginePlan.split("\n").slice(0, 9).join("\n"));
} finally {
  await service.close();
  await rake.close();
}
