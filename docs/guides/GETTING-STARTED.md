# Getting Started

This guide covers what actually works today: the embedded runtime, the local
filesystem, SFTP, PostgreSQL, and REST connectors, SQL querying over staged
CSV/JSON/JSONL files, bounded flows, and embedded/isolated execution.

## Requirements

- Node.js 22 or newer
- pnpm 12 (only needed when working from this repository)

## Install from npm

```bash
npm install rake-runtime rake-connector-filesystem rake-query rake-query-duckdb
```

The CLI is available as `rake-cli`:

```bash
npm install --global rake-cli
rake --help
```

## Install from this repository

```bash
pnpm install
pnpm build
```

## Create a runtime

```ts
import { Rake } from "rake-runtime";
import { filesystemConnector } from "rake-connector-filesystem";

const rake = await Rake.create({
  connectors: [filesystemConnector],
  sources: {
    local: {
      connector: "filesystem",
      config: { root: "./data" },
    },
  },
});
```

- Connectors are passed explicitly. Nothing is loaded implicitly.
- Sources are named; the name is how you refer to them.
- Connections are **lazy** by default: the connector connects on first use. Use
  `connect: "eager"` on the runtime or a source to connect at creation time.

## Discover capabilities

```ts
const source = rake.source("local");
console.log(source.capabilities());      // ["storage.list", "storage.stat", "storage.read", "storage.write", "storage.delete"]
console.log(source.supports("storage.write")); // true
```

Check capabilities before building UI or workflows on top of a source.

## List and stat

```ts
import { listFiles, statFile } from "rake-connector-filesystem";

const listing = await listFiles(source, { path: ".", recursive: true });
for (const entry of listing.entries) {
  console.log(entry.type, entry.size, entry.path);
}

const info = await statFile(source, { path: "people.csv" });
console.log(info.size, info.modifiedAt);
```

## Stream a file

```ts
import { readFile } from "rake-connector-filesystem";

for await (const chunk of readFile(source, { path: "people.csv" })) {
  // chunk is Uint8Array; consume incrementally
}
```

Reads are bounded by `maxReadBytes` (64 MiB by default) and delivered in chunks
of at most 64 KiB.

## Write and delete files

```ts
import { deletePath, writeFile } from "rake-connector-filesystem";

const result = await writeFile(source, {
  path: "reports/q1.csv",
  data: "id,amount\n1,10\n",
  createParents: true,
});
// { path: "reports/q1.csv", bytesWritten: 15, created: true, overwritten: false }

await writeFile(source, {
  path: "exports/people.csv",
  data: csvText,
  overwrite: true,
});

await deletePath(source, { path: "exports", recursive: true });
```

- `data` is UTF-8 by default. Set `encoding: "base64"` to write binary content.
- Writes fail when the destination exists unless `overwrite: true`.
- `atomic: true` (the default) writes a temporary file and renames it into place,
  so readers never observe partial content.
- `createParents` creates missing directories beneath the root.
- `maxWriteBytes` (64 MiB by default) bounds a single write.
- Paths remain confined to `root`; traversal, escaping absolute paths, and
  symlinked parents outside the root are rejected.
- `delete` removes files, symlinks, or directories. Non-empty directories need
  `recursive: true`; `missingOk: true` turns a missing path into
  `{ deleted: false }`. Deleting the configured root is refused.

The same operations exist on SFTP as `writeRemoteFile` and `deleteRemotePath`,
with `maxWriteBytes` and `maxDeleteEntries` bounds.

## Connect to SFTP

SFTP uses the same operation shapes with a different factory. Host-key
verification is mandatory: supply trusted OpenSSH key lines, `SHA256:`
fingerprints, or a `known_hosts` file/lines, or configuration is rejected.

```ts
import { createSftpConnector, listRemoteFiles } from "rake-connector-sftp";

const sftpRake = await Rake.create({
  connectors: [createSftpConnector()],
  sources: {
    archive: {
      connector: "sftp",
      config: {
        host: "sftp.example.com",
        username: "deploy",
        root: "/srv/export",
        passwordSecret: "sftp/password",
        knownHostsFile: "/home/deploy/.ssh/known_hosts",
      },
    },
  },
  secrets: {
    get: async (reference) => keychain.read(reference),
  },
});

const remote = await listRemoteFiles(sftpRake.source("archive"), { recursive: true });
```

`knownHostsFile` is read at connect time and bounded to 1 MiB. Plain, wildcard,
negated, hashed, and `[host]:port` entries are supported, and `@revoked` entries
win over trusting entries. Host certificates and `@cert-authority` lines are not
supported. Inline `knownHosts` lines are combined with the file. You can also
keep using `hostKeys` or `hostKeyFingerprints`.

`passwordSecret`, `privateKeySecret`, and `passphraseSecret` are references
resolved by the runtime provider. Configure exactly one of password or
private-key authentication. Inline `password`/`privateKey` values also work for
embedded use, but they are discouraged and never logged.

Remote paths are POSIX paths relative to `root`; paths escaping it fail with
`RAKE_PATH_ESCAPE`, and symlinks follow the same fail-closed policy as the
filesystem connector.

## Connect to PostgreSQL

PostgreSQL exposes native database operations, not file operations. Values are
always bound; `query` streams rows through a cursor.

```ts
import {
  executePostgres,
  inspectPostgresSchema,
  postgresConnector,
  queryPostgres,
  runPostgresTransaction,
} from "rake-connector-postgres";

const pgRake = await Rake.create({
  connectors: [postgresConnector],
  sources: {
    warehouse: {
      connector: "postgres",
      config: {
        host: "db.example.com",
        database: "analytics",
        user: "rake_reader",
        passwordSecret: "postgres/password",
        ssl: true,
      },
    },
  },
  secrets: {
    get: async (reference) => keychain.read(reference),
  },
});

const source = pgRake.source("warehouse");

for await (const row of queryPostgres(source, {
  sql: "SELECT id, name FROM accounts WHERE id >= $1 ORDER BY id",
  params: [100],
})) {
  console.log(row);
}

await executePostgres(source, {
  sql: "UPDATE accounts SET active = $1 WHERE id = $2",
  params: [false, 42],
});
```

Capabilities are `database.query`, `database.scan`, `database.execute`,
`database.transaction`, and `database.schema`. `scan` accepts a normalized
projection/predicate descriptor (never SQL) for use as a query dataset; it is not
automatic SQL planning or cross-database federation. A transaction accepts a
bounded list of statements:

```ts
await runPostgresTransaction(source, {
  statements: [
    { sql: "UPDATE accounts SET balance = balance - $1 WHERE id = $2", params: [10, 1] },
    { sql: "UPDATE accounts SET balance = balance + $1 WHERE id = $2", params: [10, 2] },
  ],
  isolationLevel: "serializable",
});
```

A failed statement rolls the whole transaction back. Aborting a query or
transaction destroys the pooled client and rejects with `RAKE_ABORTED`.

Schema introspection reads `pg_catalog` with bound parameters and bounded
results:

```ts
const schema = await inspectPostgresSchema(source, { schema: "public" });
for (const table of schema.tables) {
  console.log(table.kind, table.name, table.columns.map((column) => column.name));
}
```

## Connect to REST

REST requests are confined to the configured `baseUrl` and optional path
prefixes. Plain HTTP, mutating methods, and redirects are opt-in.

```ts
import { paginateRest, requestRest, restConnector } from "rake-connector-rest";

const apiRake = await Rake.create({
  connectors: [restConnector],
  sources: {
    api: {
      connector: "rest",
      config: {
        baseUrl: "https://api.example.com/v1/",
        allowedPathPrefixes: ["/v1/accounts/"],
        allowedMethods: ["GET"],
        auth: { type: "bearer", tokenSecret: "api/token" },
        pagination: { mode: "json", recordsPath: "data", nextPath: "meta.next" },
      },
    },
  },
  secrets: {
    get: async (reference) => keychain.read(reference),
  },
});

const response = await requestRest(apiRake.source("api"), {
  path: "accounts/42",
  query: { expand: "owner" },
});

for await (const record of paginateRest(apiRake.source("api"), { path: "accounts" })) {
  console.log(record);
}
```

Capabilities are `api.request` and streamed `api.paginate`. `request` returns a
decoded response record (`status`, `headers`, `format`, `body`, `bytes`), and
`paginate` supports RFC 5988 `Link` headers or a JSON next pointer. Response
bytes, pages, records, and total bytes are bounded. Cross-origin redirects and
pagination links fail with `RAKE_PATH_ESCAPE`.

## Handle errors

Every framework error is a `RakeError` with a stable code:

```ts
import { RakeError } from "rake-runtime";

try {
  await source.execute("list", { path: "../outside" });
} catch (error) {
  if (error instanceof RakeError) {
    console.error(error.code);    // e.g. RAKE_PATH_ESCAPE
    console.error(error.context); // redacted
  }
}
```

## Cancellation and timeouts

```ts
const controller = new AbortController();

const promise = source.execute("list", { path: "." }, {
  signal: controller.signal,
  timeoutMs: 5_000,
});

controller.abort();
```

You can also set a runtime-wide default:

```ts
Rake.create({ connectors, sources, defaultTimeoutMs: 10_000 });
```

## Query files with SQL

The query layer is engine-agnostic. The optional DuckDB adapter is the first
engine implementation:

```ts
import { createQueryService } from "rake-query";
import { createDuckDBQueryEngine } from "rake-query-duckdb";

const queries = createQueryService({
  engine: () => createDuckDBQueryEngine(),
});

try {
  const result = await queries.query(
    [
      {
        name: "people",
        source,
        sourceName: "local",
        path: "people.csv",
        format: "csv",
      },
    ],
    "SELECT team, count(*) AS n FROM people WHERE id > ? GROUP BY team ORDER BY n DESC",
    [0],
  );

  for await (const row of result.rows) {
    console.log(row);
  }
} finally {
  await queries.close();
}
```

- Datasets are streamed from their connector into a private temporary
  directory, then scanned locally. Every dataset reports `staged-scan` unless it
  opts into a direct local scan with `directPath` and a `directScan` policy (that
  dataset reports `direct-scan` and is read in place from an allowed directory),
  or it carries a normalized `scan` descriptor for a connector advertising
  `dataset.scan` (that dataset reports `pushdown` and its rows are staged as JSON
  Lines). Rake does not parse SQL to derive scan descriptors, and there is no
  distributed federation or join/aggregate pushdown.
- Values are bound as parameters; SQL text is trusted and limited to one
  read-only `SELECT`.
- Staging enforces byte and line limits and is removed on success, failure,
  abort, early exit, and `close()`.
- See the [query engine document](../architecture/QUERY-ENGINE.md) for limits,
  type inference behaviour, direct-scan policy, and error codes, and
  [`examples/file-query`](../../examples/file-query) for a runnable example.

### Join a pushed-down PostgreSQL scan with a local CSV

A PostgreSQL dataset can carry a normalized `scan` descriptor. PostgreSQL
validates the identifiers, binds the predicate values, and applies the
projection and `AND`-combined predicates; Rake stages the scan output as JSON
Lines and DuckDB joins it with locally staged files:

```ts
const result = await queries.query(
  [
    {
      name: "owners",
      source: rake.source("local"),
      sourceName: "local",
      path: "owners.csv",
      format: "csv",
    },
    {
      name: "orders",
      source: pgRake.source("warehouse"),
      sourceName: "warehouse",
      scan: {
        table: "orders",
        columns: ["person_id", "amount"],
        where: [{ column: "amount", op: ">=", value: 6 }],
      },
    },
  ],
  [
    "SELECT o.owner, sum(p.amount) AS total",
    "FROM owners o JOIN orders p ON p.person_id = o.id",
    "GROUP BY o.owner ORDER BY total DESC, o.owner",
  ].join(" "),
);
```

The plan reports `staged-scan` for `owners` and `pushdown` for `orders`. The
descriptor is explicitly caller-supplied: Rake does not parse SQL to derive
projections or predicates, does not push joins or aggregates into PostgreSQL,
and fails the query if the scan fails rather than retrying another strategy.
See [`examples/postgres-scan-query`](../../examples/postgres-scan-query) for a
runnable version that also falls back to local CSV snapshots when
`RAKE_POSTGRES_*` is unset.

## Process streams with flows

`rake-flow` provides lazy, pull-based transforms. Nothing starts until a sink
or `for await` consumes the stream, and closing the consumer closes the source.

```ts
import { batch, filter, map, writeToSink } from "rake-flow";

const controller = new AbortController();

const written = await writeToSink(
  batch(
    map(
      filter(records(), (record) => record.active, { signal: controller.signal }),
      enrich,
      { concurrency: 4, signal: controller.signal },
    ),
    500,
  ),
  {
    write: (items) => destination.writeAll(items),
    close: () => destination.flush(),
  },
  { signal: controller.signal },
);
```

- `map` preserves input order while running up to `concurrency` callbacks.
- `validate` fails with `RAKE_VALIDATION_FAILED` unless `onInvalid: "skip"`.
- `batch` caps one batch at 100,000 items.
- `writeToSink` closes the sink exactly once, including on failure or abort.
- See the [flow document](../architecture/FLOW.md) for operator semantics and
  limits, and [`examples/flow-execution`](../../examples/flow-execution).

## Execute work

Execution providers share one request/event/result contract. Register handlers
explicitly; an operation name never loads or evaluates code from input.

```ts
import { createEmbeddedExecutionProvider } from "rake-execution";

const provider = createEmbeddedExecutionProvider({
  maxResultItems: 10_000,
  handlers: {
    normalize: { streaming: false, handler: (input) => normalize(input) },
    exportRows: {
      streaming: true,
      async *handler(input, context) {
        for (const [index, row] of rows(input).entries()) {
          context.progress(index + 1, undefined);
          yield row;
        }
      },
    },
  },
});

try {
  const result = await provider.execute(
    { operation: "normalize", input: rows },
    { timeoutMs: 30_000 },
  );

  for await (const event of provider.stream({ operation: "exportRows", input: rows })) {
    // started, progress, item, completed
  }
} finally {
  await provider.close();
}
```

For process separation, use the isolated provider. It starts one worker process
per execution and speaks a strict NDJSON protocol:

```ts
import { createIsolatedExecutionProvider } from "rake-execution";

const isolated = createIsolatedExecutionProvider({
  workerPath: process.execPath,
  workerArgs: [new URL("./worker.mjs", import.meta.url).pathname],
  startupTimeoutMs: 5_000,
  cancelGraceMs: 500,
});

await isolated.execute({ operation: "sum", input: [1, 2, 3] });
await isolated.close();
```

The worker must send a `ready` message with `protocolVersion: "1.0.0"`, then
handle `run`, `cancel`, `ping`, and `shutdown` messages. Every message is
validated; oversized lines, unknown fields, unexpected ids, and version
mismatches fail closed. A worker that crashes or exits early fails the execution
and is terminated.

**The isolated provider is not a security sandbox.** The child inherits the
parent environment, filesystem, and network. Use OS/container restrictions if you
need to run untrusted code. See
[`EXECUTION-MODEL.md`](../architecture/EXECUTION-MODEL.md).

## Always close

```ts
try {
  // work
} finally {
  await rake.close();
}
```

`close()` is idempotent and closes connector instances in reverse order.

Finally, use the CLI for the same runtime without writing code:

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

The CLI reads a strict JSON configuration, resolves secrets from environment
variables, bounds input and streamed items, and prints JSON or JSON Lines.
Queries accept file datasets, explicit `--file-dataset` descriptor files for
CSV/JSON parse options, explicit `--scan-dataset` descriptor files for
connectors advertising `dataset.scan`, and opt-in local in-place scans declared
with `--direct-dataset` or a descriptor `directPath` plus `--direct-root`; see
the CLI guide for the descriptor formats and direct-scan rules. Query deadlines
are available with `--timeout-ms` (exit `1` with `RAKE_TIMEOUT`, distinct from
`Ctrl+C`/`RAKE_ABORTED` exit `130`). The CLI loads its compiled-in
connectors and any modules explicitly passed with repeated `--plugin` flags
(the command line is the allow-list); configuration files cannot name a package
to import. See the
[CLI guide](CLI.md) and [`examples/cli`](../../examples/cli).

## What is not available

No remote execution provider (the protocol is designed only), no scheduler or
queue, and no hardened sandbox for untrusted workers. PostgreSQL has no
cross-source SQL, distributed federation, or automatic SQL-planned pushdown; it
does expose a caller-described `scan` descriptor. REST has no OpenAPI discovery,
retries, caller-supplied headers, or streaming request/response bodies. Query
support covers staged CSV/JSON/JSONL, opt-in direct local scans, and staged
connector scan output through the DuckDB adapter; there is no Parquet, join
pushdown, or automatic SQL planning. Flow transforms do not include joins,
stateful windows, or retries. The CLI has no server mode, dedicated write
subcommand, isolated execution command, or plugin discovery; storage writes and
deletes go through `rake run --operation write|delete`. If a guide or example
suggests otherwise, it is wrong — please fix it.
