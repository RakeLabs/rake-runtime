/**
 * Plain-Node consumer used by `package-dist.test.ts`.
 *
 * It deliberately imports only `packages/<name>/dist/index.js` through file
 * URLs and runs outside Vitest, so no source aliases or test transforms can
 * hide a packaging mistake. It prints one JSON summary line on success.
 */

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const repositoryRoot = process.env.RAKE_REPO_ROOT;
if (repositoryRoot === undefined || repositoryRoot.length === 0) {
  throw new Error("RAKE_REPO_ROOT must point at the repository root");
}

function load(name) {
  return import(
    pathToFileURL(path.join(repositoryRoot, "packages", name, "dist", "index.js")).href
  );
}

const requiredExports = {
  "connector-sdk": [
    "defineConnector",
    "isRakeError",
    "KNOWN_CAPABILITIES",
    "RakeError",
    "redact",
    "runConnectorConformance",
  ],
  core: ["Rake", "RakeError", "createConsoleLogger", "isRakeError"],
  "connector-filesystem": [
    "filesystemConnector",
    "filesystemManifest",
    "listFiles",
    "readFile",
    "statFile",
  ],
  "connector-sftp": [
    "createHostKeyVerifier",
    "createSftpConnector",
    "listRemoteFiles",
    "ssh2TransportFactory",
  ],
  "connector-postgres": [
    "executePostgres",
    "inspectPostgresSchema",
    "pgTransportFactory",
    "postgresConnector",
    "queryPostgres",
    "runPostgresTransaction",
  ],
  "connector-rest": ["fetchHttpClient", "paginateRest", "requestRest", "restConnector"],
  query: ["assertSql", "createQueryService", "stageDatasets"],
  "query-duckdb": ["createDuckDBQueryEngine"],
  flow: ["batch", "filter", "flatMap", "map", "pipeline", "validate", "writeToSink"],
  execution: [
    "createEmbeddedExecutionProvider",
    "createIsolatedExecutionProvider",
    "encodeWorkerInput",
  ],
  cli: ["BUILT_IN_CONNECTORS", "describeFailure", "loadConfig", "runCli"],
};

const modules = {};
for (const [name, exports] of Object.entries(requiredExports)) {
  const loaded = await load(name);
  for (const key of exports) {
    if (!(key in loaded)) {
      throw new Error(`Built package "${name}" does not export "${key}"`);
    }
  }
  modules[name] = loaded;
}

const { Rake, RakeError } = modules.core;
const { filesystemConnector, listFiles, readFile, statFile } = modules["connector-filesystem"];
const { restConnector, requestRest } = modules["connector-rest"];
const { createQueryService } = modules.query;
const { createDuckDBQueryEngine } = modules["query-duckdb"];
const { filter, map, writeToSink } = modules.flow;
const { createEmbeddedExecutionProvider } = modules.execution;

const people = "id,name,team\n1,Ada,platform\n2,Grace,data\n3,Linus,runtime\n4,Alan,data\n";
const orders = [
  '{"orderId":1,"person_id":1,"amount":10.5}',
  '{"orderId":2,"person_id":2,"amount":20}',
  '{"orderId":3,"person_id":1,"amount":5}',
  '{"orderId":4,"person_id":4,"amount":7.25}',
  '{"orderId":5,"person_id":3,"amount":12}',
].join("\n");

const dataRoot = await mkdtemp(path.join(os.tmpdir(), "rake-dist-consumer-"));
await writeFile(path.join(dataRoot, "people.csv"), people, "utf8");
await writeFile(path.join(dataRoot, "orders.jsonl"), `${orders}\n`, "utf8");

const server = createServer((request, response) => {
  if (request.url === "/records") {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ records: [{ id: 1 }, { id: 2 }] }));
    return;
  }
  response.writeHead(404, { "content-type": "text/plain" });
  response.end("missing");
});
await new Promise((resolve, reject) => {
  server.once("error", reject);
  server.listen(0, "127.0.0.1", resolve);
});
const address = server.address();
if (address === null || typeof address === "string") {
  throw new Error("Expected a TCP address");
}

let rake;
let service;
let embedded;
try {
  rake = await Rake.create({
    connectors: [filesystemConnector, restConnector],
    sources: {
      local: { connector: "filesystem", config: { root: dataRoot } },
      api: {
        connector: "rest",
        config: {
          baseUrl: `http://127.0.0.1:${String(address.port)}/`,
          allowInsecureHttp: true,
          allowedPathPrefixes: ["/records"],
          allowedMethods: ["GET"],
          timeoutMs: 5_000,
        },
      },
    },
  });

  const local = rake.source("local");
  const listing = await listFiles(local, { path: ".", recursive: true });
  const names = listing.entries.map((entry) => entry.name).sort();

  const chunks = [];
  for await (const chunk of readFile(local, { path: "people.csv" })) {
    chunks.push(Buffer.from(chunk));
  }
  const content = Buffer.concat(chunks).toString("utf8");
  const stat = await statFile(local, { path: "people.csv" });

  const rest = await requestRest(rake.source("api"), { path: "/records" });

  let errorCode = null;
  try {
    await local.execute("list", { path: "../outside" });
  } catch (error) {
    if (!(error instanceof RakeError)) {
      throw new Error("Connector errors must remain instances of the exported RakeError");
    }
    errorCode = error.code;
  }

  service = createQueryService({
    engine: () => createDuckDBQueryEngine({ memoryLimit: "256MB" }),
  });
  const result = await service.query(
    [
      {
        name: "people",
        source: local,
        sourceName: "local",
        path: "people.csv",
        format: "csv",
      },
      {
        name: "orders",
        source: local,
        sourceName: "local",
        path: "orders.jsonl",
        format: "jsonl",
      },
    ],
    [
      "SELECT p.name, sum(o.amount) AS total",
      "FROM people p JOIN orders o ON o.person_id = p.id",
      "GROUP BY p.name ORDER BY total DESC, p.name",
    ].join(" "),
    [],
  );
  const queryRows = [];
  for await (const row of result.rows) {
    queryRows.push({ name: row.name, total: String(row.total) });
  }
  await result.close();

  const flowInput = (async function* generate() {
    yield 1;
    yield 2;
    yield 3;
    yield 4;
  })();
  const flowRows = [];
  await writeToSink(
    map(
      filter(flowInput, (value) => value > 1),
      (value) => value * 10,
    ),
    {
      write(item) {
        flowRows.push(item);
      },
    },
  );

  embedded = createEmbeddedExecutionProvider({
    handlers: {
      add: {
        streaming: false,
        handler: (input) => input.a + input.b,
      },
    },
  });
  const execution = await embedded.execute({ operation: "add", input: { a: 1, b: 2 } });

  process.stdout.write(
    `${JSON.stringify({
      modules: Object.keys(modules).sort(),
      names,
      contentMatches: content === people,
      statBytes: stat.size,
      rest: { status: rest.status, records: rest.body.records.length },
      errorCode,
      queryRows,
      flowRows,
      execution: execution.value,
    })}\n`,
  );
} finally {
  if (embedded !== undefined) {
    await embedded.close();
  }
  if (service !== undefined) {
    await service.close();
  }
  if (rake !== undefined) {
    await rake.close();
  }
  server.closeAllConnections();
  await new Promise((resolve) => {
    server.close(() => {
      resolve();
    });
  });
  await rm(dataRoot, { recursive: true, force: true });
}
