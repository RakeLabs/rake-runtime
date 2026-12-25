# Rake Runtime

**One runtime for all your data.** Connect. Query. Process. Execute.

Rake is an open-source, embeddable, extensible **Universal Data Runtime** for
TypeScript and Node.js. It gives developers one consistent architecture for
connecting to, querying, processing, and executing operations across
heterogeneous data sources.

Rake is **not** a database, database server, ORM, warehouse, hosted platform, or
mandatory SaaS product. It is a framework that works with the systems you
already run. Databases are one class of source alongside files, storage systems,
APIs, and messaging platforms.

## Status: early and deliberately narrow

This repository implements a real, tested vertical slice. It does not implement
the whole vision yet, and the documentation says so plainly.

| Area | Status |
| --- | --- |
| Monorepo, build, lint, typecheck, tests, CI | Implemented |
| Connector SDK: manifests, capabilities, contexts, errors, conformance kit | Implemented |
| Core runtime: named sources, lifecycle, capability gating, cancellation | Implemented |
| Local filesystem connector: `list`, `stat`, streamed `read`, `write`, `delete` | Implemented |
| SFTP connector: `list`, `stat`, streamed `read`, `write`, `delete`; mandatory host-key verification with pinned keys, fingerprints, or `known_hosts` | Implemented |
| PostgreSQL connector: streamed `query`, validated `scan` pushdown, `execute`, bounded `transaction`, `schema` | Implemented |
| REST connector: `request`, streamed `paginate` with origin/path and size policy | Implemented |
| Query service + DuckDB adapter: SQL over staged CSV/JSON/JSONL files, with opt-in direct local scans | Implemented |
| Flow / streaming transforms | Implemented (`map`, `filter`, `flatMap`, `validate`, `batch`, sink writing) |
| Execution providers (embedded, isolated) | Implemented |
| Execution provider (remote) | Designed only, not implemented |
| CLI: discovery, config validation, sources, operations, SQL, explicit connector plugins | Implemented |

Nothing above should be assumed to work unless the table says it does.

## Quick start

```ts
import { Rake } from "@rake/core";
import { filesystemConnector, listFiles, readFile } from "@rake/connector-filesystem";

const rake = await Rake.create({
  connectors: [filesystemConnector],
  sources: {
    local: { connector: "filesystem", config: { root: "./data" } },
  },
});

try {
  const source = rake.source("local");

  // Capabilities are discoverable before use.
  console.log(source.capabilities());

  const listing = await listFiles(source, { recursive: true });
  console.log(listing.entries.map((entry) => entry.path));

  // Reads are streamed in bounded chunks.
  for await (const chunk of readFile(source, { path: "people.csv" })) {
    // consume bytes
  }
} finally {
  await rake.close();
}
```

A runnable version lives in [`examples/filesystem-list`](./examples/filesystem-list).

SFTP sources use the same helpers after swapping the connector:

```ts
import { createSftpConnector, listRemoteFiles } from "@rake/connector-sftp";

const rake = await Rake.create({
  connectors: [createSftpConnector()],
  sources: {
    archive: {
      connector: "sftp",
      config: {
        host: "sftp.example.com",
        username: "deploy",
        root: "/srv/export",
        passwordSecret: "sftp/password", // resolved by the runtime secret provider
        hostKeyFingerprints: ["SHA256:..."], // or knownHostsFile; verification cannot be disabled
      },
    },
  },
  secrets: { get: (reference) => keychain.read(reference) },
});

const listing = await listRemoteFiles(rake.source("archive"), { recursive: true });
```

PostgreSQL sources use native operations with bound parameters:

```ts
import { executePostgres, postgresConnector, queryPostgres } from "@rake/connector-postgres";

const rake = await Rake.create({
  connectors: [postgresConnector],
  sources: {
    warehouse: {
      connector: "postgres",
      config: {
        host: "db.example.com",
        database: "analytics",
        user: "rake_reader",
        passwordSecret: "postgres/password", // resolved by the runtime secret provider
        ssl: true,
      },
    },
  },
  secrets: { get: (reference) => keychain.read(reference) },
});

for await (const row of queryPostgres(rake.source("warehouse"), {
  sql: "SELECT id, name FROM accounts WHERE id >= $1 ORDER BY id",
  params: [100],
})) {
  // one row per object; results are streamed through a cursor
}

await executePostgres(rake.source("warehouse"), {
  sql: "UPDATE accounts SET active = $1 WHERE id = $2",
  params: [false, 42],
});
```

REST sources are bounded by configuration, not by caller-supplied URLs:

```ts
import { paginateRest, requestRest, restConnector } from "@rake/connector-rest";

const rake = await Rake.create({
  connectors: [restConnector],
  sources: {
    api: {
      connector: "rest",
      config: {
        baseUrl: "https://api.example.com/v1/",
        allowedMethods: ["GET"],
        auth: { type: "bearer", tokenSecret: "api/token" },
        pagination: { mode: "json", recordsPath: "data", nextPath: "meta.next" },
      },
    },
  },
  secrets: { get: (reference) => keychain.read(reference) },
});

const response = await requestRest(rake.source("api"), { path: "accounts/42" });
for await (const record of paginateRest(rake.source("api"), { path: "accounts" })) {
  // one record per page entry
}
```

## Query files with SQL

The query service is engine-agnostic; the optional DuckDB adapter is the first
engine implementation. Datasets are streamed through their connector into a
private temporary directory, then scanned locally:

```ts
import { createQueryService } from "@rake/query";
import { createDuckDBQueryEngine } from "@rake/query-duckdb";

const queries = createQueryService({
  engine: () => createDuckDBQueryEngine(),
  limits: { maxBytesPerDataset: 64 * 1024 * 1024 },
});

try {
  const result = await queries.query(
    [{ name: "people", source: rake.source("local"), path: "people.csv", format: "csv" }],
    "SELECT team, count(*) AS n FROM people WHERE id > ? GROUP BY team",
    [0],
  );

  for await (const row of result.rows) {
    console.log(row);
  }
} finally {
  await queries.close();
}
```

Every dataset reports the strategy that actually ran: `staged-scan` for files
streamed into a private staging directory, `direct-scan` for opted-in local files
read in place from an allowed directory, and `pushdown` for caller-described
connector scans staged as JSON Lines. Rake does not parse SQL to derive
projections or predicates. See
[`examples/file-query`](./examples/file-query) for a runnable join across two
formats and [`examples/postgres-scan-query`](./examples/postgres-scan-query) for
a caller-described PostgreSQL scan joined with a local CSV (with an offline CSV
fallback), plus
[`docs/architecture/QUERY-ENGINE.md`](./docs/architecture/QUERY-ENGINE.md)
for limits, inference behaviour, scan descriptors, and error codes.

## Process and execute

`@rake/flow` adds lazy, bounded transforms over `AsyncIterable`:

```ts
import { batch, filter, map, writeToSink } from "@rake/flow";

await writeToSink(
  batch(
    map(filter(readRecords(), (record) => record.active), enrich, { concurrency: 4 }),
    500,
  ),
  { write: (items) => store.writeAll(items), close: () => store.flush() },
);
```

`@rake/execution` exposes embedded and isolated providers behind one contract.
Handlers are registered explicitly; no request can name code to load or evaluate.

```ts
import { createEmbeddedExecutionProvider } from "@rake/execution";

const provider = createEmbeddedExecutionProvider({
  handlers: {
    clean: { streaming: false, handler: (input) => normalize(input) },
  },
});

const result = await provider.execute({ operation: "clean", input: rows });
await provider.close();
```

The isolated provider starts one operator-supplied child process per execution
over a strict NDJSON protocol with bounded messages, version negotiation,
cancellation, deadlines, and guaranteed process termination. It is **process and
failure separation, not a security sandbox**: workers inherit the environment,
filesystem, and network. See
[`examples/flow-execution`](./examples/flow-execution),
[`docs/architecture/FLOW.md`](./docs/architecture/FLOW.md), and
[`docs/architecture/EXECUTION-MODEL.md`](./docs/architecture/EXECUTION-MODEL.md).

## Use the CLI

`@rake/cli` exposes the same runtime from the command line. Configuration is a
strict JSON file; connectors come from a compiled-in allow-list plus explicit
`--plugin` modules and secrets are
read from environment variables named in the file.

```bash
pnpm build
node packages/cli/bin/rake.mjs connectors list
node packages/cli/bin/rake.mjs config validate --config rake.json
node packages/cli/bin/rake.mjs run --config rake.json --source data \
  --operation list --input '{"path":"."}'
node packages/cli/bin/rake.mjs query --config rake.json \
  --dataset people=data:people.csv:csv \
  --sql 'SELECT team, count(*) AS n FROM people GROUP BY team'
```

Output is JSON or JSON Lines; errors are JSON with stable codes. Queries accept
staged file datasets (including `--file-dataset` JSON descriptors for CSV/JSON
parse options), explicit `--scan-dataset table=source:descriptor.json`
connector scans, and opt-in local in-place scans declared with
`--direct-dataset` or a descriptor `directPath` plus `--direct-root` (all
validated by `@rake/query`; never derived from SQL). `rake query --timeout-ms`
bounds setup, staging, and execution and reports `RAKE_TIMEOUT` after
cooperatively cancelling work and cleaning up staging. The CLI
has no server mode, no plugin discovery, and no isolated execution command;
external connectors load only from repeatable `--plugin <module>` flags, and
storage writes go through `rake run --operation write`. See
[`docs/guides/CLI.md`](./docs/guides/CLI.md) and
[`examples/cli`](./examples/cli).

## Packages

| Package | Purpose |
| --- | --- |
| `@rake/connector-sdk` | Connector contract, manifests, capabilities, contexts, errors, conformance kit. |
| `@rake/core` | Embedded runtime: source registry, lifecycle, capability-gated dispatch. |
| `@rake/connector-filesystem` | Root-confined local filesystem connector. |
| `@rake/connector-sftp` | Root-confined SFTP connector with mandatory host-key verification and `known_hosts` support. |
| `@rake/connector-postgres` | Pooled PostgreSQL connector: streamed parameterized `query`, validated `scan` projection/predicate pushdown, `execute`, bounded `transaction`, bounded `schema` introspection. |
| `@rake/connector-rest` | Policy-bounded REST connector: `request`, streamed `paginate`, secret-reference auth. |
| `@rake/query` | Engine-agnostic query service: bounded staging, planning metadata, streamed rows, cancellation. |
| `@rake/query-duckdb` | Optional DuckDB engine adapter for `@rake/query`. |
| `@rake/flow` | Lazy, cancellable streaming transforms and bounded sink writing. |
| `@rake/execution` | Embedded and isolated execution providers behind one contract. |
| `@rake/cli` | Command-line discovery, config validation, source inspection, operations, SQL queries, and explicitly loaded connector plugins over an allow-list. |

All packages are currently `private` and unpublished. Nothing is published to a
registry by this repository.

## Design principles

- **Capability-driven.** A source advertises only what it can actually do. The
  runtime checks capabilities before dispatching an operation.
- **Query is layered, not assumed.** SQL is available through an optional engine
  adapter over sources that can stream bytes. Results report how each dataset
  was accessed (`staged-scan`, opt-in `direct-scan` for allowed local files, or
  `pushdown` for a caller-described connector `scan`), and connectors are not
  forced to pretend they are databases. Rake does not parse SQL to derive
  pushdown descriptors, and joins/aggregates stay in the local engine.
- **Native semantics.** Connectors are not forced into a universal CRUD shape.
  The filesystem connector offers `list`, `stat`, `read`, `write`, and `delete`;
  PostgreSQL offers `query`, `scan`, `execute`, `transaction`, and `schema`;
  REST offers `request` and `paginate`. None of them pretends to share
  operations it does not implement.
- **Streaming-first.** Large reads are streamed with backpressure and bounded
  chunk sizes. Nothing buffers an entire file to return it.
- **Explicit registration.** There is no global mutable registry. Connectors are
  passed in explicitly and sources are named by configuration.
- **Deterministic cleanup.** Partial initialization failures roll back, and
  `close()` is idempotent.
- **Honest limits.** Safe defaults over convenience: path traversal is rejected,
  symlinks fail closed, host keys are always verified, and byte limits are
  enforced.

## Non-goals for the first release

- A database server or replacement storage engine.
- A hosted control plane or mandatory account system.
- A warehouse, lakehouse, scheduler, or orchestration platform.
- A visual no-code builder or plugin marketplace.
- Hundreds of connectors before the SDK stabilizes.
- A custom SQL parser or query engine.

## Development

Requirements: Node.js 22 or newer, pnpm 12.

The DuckDB adapter ships prebuilt native binaries for Windows x64/arm64, macOS
x64/arm64, and Linux x64/arm64 (glibc and musl). No C++ toolchain is required.

```bash
pnpm install
pnpm format:check
pnpm lint
pnpm typecheck
pnpm test
pnpm build
pnpm test:integration
```

Or run everything in sequence:

```bash
pnpm check
```

Coverage is enforced by `pnpm test:coverage`.

See [`CONTRIBUTING.md`](./CONTRIBUTING.md) for conventions and the connector
authoring workflow, [`docs/API-STABILITY.md`](./docs/API-STABILITY.md) for the
pre-1.0 compatibility policy, [`CHANGELOG.md`](./CHANGELOG.md) for changes, and
[`docs/implementation/STATUS.md`](./docs/implementation/STATUS.md) for the
current verified state, limitations, and open release risks.

## License

Apache-2.0. See [`LICENSE`](./LICENSE).
