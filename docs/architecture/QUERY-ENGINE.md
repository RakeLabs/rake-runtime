# Query Engine

Status: **implemented** for staged files, opt-in direct local scans, and
caller-described connector scan pushdown. SQL runs over CSV, JSON,
and JSONL files through a replaceable engine adapter. A caller may also describe
one relation projection/predicate for a connector that advertises
`dataset.scan`; the connector scans it and the local engine joins the result.
Rake does not parse SQL to derive pushdown, and there is no distributed
federation.

## Principle

Querying is a capability layered over eligible sources. It is not a claim that
every connector is a database. In this slice, a dataset is queryable when a
connector can stream its bytes with `read`; Rake stages those bytes to disk and
lets the engine scan them locally. A caller may explicitly opt a local dataset
into an in-place `direct-scan` inside operator-allowed directories, or describe
a normalized scan for a connector that advertises `dataset.scan`. The local
engine still executes the full SQL.

## Packages

| Package | Purpose |
| --- | --- |
| `@rake/query` | Engine-agnostic query service: validation, bounded staging, planning metadata, streamed results, cancellation, cleanup. |
| `@rake/query-duckdb` | DuckDB adapter implementing the `QueryEngine` interface. Optional; isolated so `@rake/core` and `@rake/query` never import DuckDB. |

## Usage

```ts
import { Rake } from "@rake/core";
import { filesystemConnector } from "@rake/connector-filesystem";
import { createQueryService } from "@rake/query";
import { createDuckDBQueryEngine } from "@rake/query-duckdb";

const rake = await Rake.create({
  connectors: [filesystemConnector],
  sources: { local: { connector: "filesystem", config: { root: "./data" } } },
});

const queries = createQueryService({
  engine: () => createDuckDBQueryEngine({ memoryLimit: "256MB" }),
});

try {
  const result = await queries.query(
    [
      {
        name: "people",
        source: rake.source("local"),
        sourceName: "local",
        path: "people.csv",
        format: "csv",
      },
    ],
    "SELECT team, count(*) AS n FROM people WHERE id > ? GROUP BY team ORDER BY n DESC",
    [0],
  );

  console.log(result.plan.strategy); // "staged-scan"
  for await (const row of result.rows) {
    console.log(row);
  }
} finally {
  await queries.close();
  await rake.close();
}
```

`query()` returns as soon as the engine has started streaming. Rows are
produced lazily; staging and engine resources are released when iteration
finishes, when the consumer `break`s, when iteration throws, through
`result.close()`, or through `queries.close()`.

To read a local file in place, add `directPath` and enable a policy:

```ts
const queries = createQueryService({
  engine: () =>
    createDuckDBQueryEngine({ allowedDirectories: ["./data", "./.rake-tmp"] }),
  tempRoot: "./.rake-tmp",
  directScan: { allowedDirectories: ["./data"] },
});
```

`directPath` must be absolute, resolve inside an allowed directory, and name a
regular file. The caller is responsible for ensuring it is the same file the
source's `read` would return. The DuckDB adapter must also allow the same
directories; the query service does not widen the engine's allow-list. The CLI
exposes the same opt-in contract with `--direct-root <absolute-dir>` and
`--direct-dataset <table=source:absolute-file[:format]>` (or a `--file-dataset`
descriptor containing `directPath`); staging remains the default and a direct
dataset without an allowed root is rejected. `--file-dataset` also exposes
per-dataset `csv`/`json` parse options and `maxBytes` through a bounded JSON
descriptor.

`csv` and `json` option objects are validated strictly: unknown properties,
non-object values, single-character fields longer than one character or
containing a line break/null byte, and options for a different format fail with
`RAKE_QUERY_INVALID` before staging.

To use a connector's normalized scan, describe the relation on the dataset:

```ts
const orders = {
  name: "orders",
  source: rake.source("pg"),
  sourceName: "pg",
  scan: {
    table: "orders",
    columns: ["id", "amount"],
    where: [{ column: "amount", op: ">=", value: 5 }],
    maxRows: 100_000,
  },
};
```

The source must advertise `dataset.scan`, and its `scan` operation receives this
descriptor unchanged. Rake stages the emitted rows as JSON Lines, registers them
as `orders`, and runs the SQL locally. The plan reports `pushdown` for that
dataset and still reports `staged-scan` or `direct-scan` for the others. The
descriptor is an optimization hint supplied by the caller; Rake does not parse
SQL to derive it or prove that it is the only filter needed.

## Execution flow

```text
QueryDataset[]                QueryEngine adapter
      │                              │
      │ 1. validate                  │
      │ 2. resolve directPath(s)     │  realpath + allowedDirectories
      │    remaining: one mkdtemp    │
      ├──▶ connector.read ──▶ file   │
      │      (chunks, limits)        │
      ├──▶ connector.scan ──▶ file   │  normalized descriptor, JSON Lines
      │      (rows, limits)          │
      │ 3. registerTable(view) ─────▶│  CREATE OR REPLACE VIEW ... AS
      │                              │  SELECT * FROM read_csv_auto(...)
      │ 4. query(sql, params) ──────▶│
      │ ◀──── streamed rows ─────────│  yieldRowObjectJs()
      │ 5. cleanup                   │
      │    close result → drop view → remove directory
```

Staged datasets use the connector `read` path, local or remote. Scan datasets use
the connector `scan` path and are staged as JSON Lines. Direct datasets skip
staging and register the canonical local file path. The filesystem and SFTP
connectors keep their own root confinement, host-key verification, symlink
policy, and byte limits; the direct-scan policy is a separate operator opt-in,
not a bypass of connector limits.

## Engine contract

```ts
interface QueryEngine {
  readonly name: string;
  registerTable(table: RegisteredTable): Promise<void>;
  dropTable(name: string): Promise<void>;
  query(sql: string, params: readonly QueryParam[]): Promise<EngineQueryResult>;
  explain(sql: string, params: readonly QueryParam[]): Promise<string>;
  abort(): void;
  close(): Promise<void>;
}
```

Implementations must stream rows, close results on every exit path, and never
require the complete result set in memory. The adapter is built lazily on the
first `query`/`explain` call.

## Strategies

Every result carries a `QueryPlan` describing what actually happened:

| Strategy | Meaning in this slice |
| --- | --- |
| `staged-scan` | Dataset was streamed by `read` into a private local file and scanned by the engine. |
| `direct-scan` | Opted-in local file read in place from an allowed directory without staging. |
| `pushdown` | A caller-described scan descriptor was sent to a connector's `scan` operation; rows were staged as JSON Lines and the local engine ran the SQL. |
| `unsupported` | Reserved for ineligible sources. Not currently reported by the service. |

`QueryPlan` also reports per-dataset `stagedBytes`, `stagedRecords` (line count
for CSV/JSONL, including the CSV header; `undefined` for JSON arrays),
`directBytes` (file size for a direct scan), the staged file name or direct
basename (never an absolute path), the parameter count, the effective
`maxResultRows`, and static notes. A mixed plan reports `staged-scan` at the
top level, names each dataset's strategy, and adds a note; `direct-scan` at the
top level means every dataset was direct, and `pushdown` means every dataset was
a scan descriptor. No strategy is upgraded silently. A pushdown plan also adds a
note that joins, aggregates, and any remaining filters ran in the local engine.

`explain()` returns the same Rake plan plus the engine-native `EXPLAIN` text.
The native text can mention staged file paths; it contains no credentials
because staged paths are generated, not derived from source credentials.

## Limits

Defaults come from `DEFAULT_QUERY_LIMITS` and can be overridden globally in
`createQueryService({ limits })` or per dataset/call.

| Bound | Default | Enforced where |
| --- | --- | --- |
| `maxBytesPerDataset` | 256 MiB | While staging; per-dataset `maxBytes` can lower it (higher values are clamped, never raise it). Applies to scan output too. For direct scans, compared against the file size before registration, also clamped to this limit. |
| `maxTotalStagedBytes` | 512 MiB | Across all staged datasets in one query |
| `maxStagingRecords` | 5,000,000 lines | While staging CSV/JSONL (line count, not parsed records) or scanning rows |
| `maxResultRows` | 1,000,000 rows | While streaming results; per-call override |

Exceeding a bound fails with `RAKE_LIMIT_EXCEEDED` and still removes staging.
There is no per-row byte limit or query timeout baked into the service; pass an
`AbortSignal` with a deadline if one is required. The CLI owns that deadline for
`rake query --timeout-ms`, combining the timer with its process cancellation
signal, passing the resulting `AbortSignal`, and mapping its own expired
deadline to `RAKE_TIMEOUT` (exit `1`) while preserving genuine query errors.
External cancellation remains `RAKE_ABORTED` (exit `130`).

## Direct local scans

Direct scan is opt-in per dataset and off by default:

1. `QueryServiceOptions.directScan.allowedDirectories` lists absolute directories.
2. `QueryDataset.directPath` names an absolute local file.
3. The service resolves both through `realpath`, requires the file to be a
   regular file strictly inside one allowed directory, and compares its size to
   the per-dataset byte limit.
4. The canonical path is registered with the engine; no staging directory or
   connector `read` call occurs for that dataset.

A symlink that resolves outside an allowed directory is rejected with
`RAKE_QUERY_INVALID`. The policy does not imply the engine has access: configure
the DuckDB adapter's `allowedDirectories` to include the same directories, or
the engine rejects the scan. Direct scan is an optimization, not a connector
capability claim; Rake cannot prove that a caller-supplied `directPath` matches
what a custom connector's `read` would return. Mixed queries stage the remaining
datasets normally.

## Caller-described pushdown scans

A `QueryDataset` with `scan` (and no `path`, `format`, `csv`, `json`, or
`directPath`) is validated before any connector call and sent to
`source.stream("scan", descriptor)`. The query service does not parse SQL to
derive descriptors, and it does not require the connector to advertise
`dataset.scan` itself; the runtime's normal capability gate rejects a source
whose manifest lacks it.

The descriptor is strictly bounded:

- `schema` (default `"public"`) and `table`: non-empty identifiers of at most 63
  characters without control characters.
- `columns`: optional non-empty ordered projection of at most 256 unique
  identifiers.
- `where`: optional conjunction of at most 32 predicates with `=`, `<>`, `<`,
  `<=`, `>`, or `>=` and a string (at most 10,000 characters, no null byte),
  finite number, or boolean value.
- `maxRows`: optional positive integer up to 10,000,000; the connector still
  applies its own smaller row limit.
- No unknown properties, `OR`, null, `IN`, `LIKE`, functions, or subqueries.

The connector receives this descriptor unchanged and is responsible for
validating identifiers against its own schema and binding literals. The CLI
exposes the same contract explicitly through
`rake query --scan-dataset <table=source:descriptor-file>`; the descriptor JSON
is validated with the same strict rules and the CLI never derives it from SQL.
Emitted
rows must be objects; they are serialized streamed, one JSON object per line,
with bigint beyond safe-integer range as string, `Date` as ISO string, and
`Uint8Array` as base64. The same per-dataset byte, total-byte, record, abort, and
cleanup bounds apply as for staged files. A non-object row fails with
`RAKE_STAGING_FAILED`; a connector `RakeError` passes through unchanged. The
staged JSON Lines file is registered in the engine exactly like any other file,
so joins and aggregates stay local. Rake does not retry against another strategy
after a scan failure; the caller chooses the strategy.

## Staging lifecycle

- One directory per query: `mkdtemp` under `QueryServiceOptions.tempRoot` or the
  OS temp directory, named `rake-query-*`, so concurrent services cannot
  collide.
- Permissions: directory `0o700`, files `0o600`, created with exclusive `wx`
  flags. POSIX modes are best-effort on Windows, where ACLs decide access.
- Files are named `<index>-<validated table name>.<extension>`; staged paths are
  never derived from credentials.
- Bytes are written as they arrive from `connector.read`; no dataset is buffered
  in memory.
- Cleanup order: close the engine result, drop registered views, remove the
  staging directory, release the query lock. Cleanup is idempotent and safe
  after a partial failure.
- `QueryService.close()` aborts in-flight queries, removes active staging
  directories, and closes the engine once.

## Cancellation

A caller `signal` cancels staging and interrupts the engine query. The service
reports `RAKE_ABORTED`; the CLI rewrites its own expired query deadline to
`RAKE_TIMEOUT` without converting genuine query failures. With DuckDB,
cancellation uses `connection.interrupt()`; the connection remains usable
afterwards, which is covered by tests. Queries are serialized with an async
mutex because one connection cannot stream two results at once.

## SQL and parameter handling

- Values are bound as positional parameters. Accepted parameter types are
  `null`, `boolean`, `number`, `bigint`, and `string`. There is no `Date`,
  buffer, or object binding; cast a string in SQL when a date/timestamp is
  needed, e.g. `?::TIMESTAMP`.
- Table names must match `[A-Za-z_][A-Za-z0-9_]*` and be unique within a query.
  They are validated and quoted, never interpolated unvalidated.
- The DuckDB adapter accepts exactly one statement and only read-only `SELECT`
  statements. Multi-statement strings and DDL/DML are rejected with
  `RAKE_QUERY_INVALID` before execution.
- SQL text itself is trusted. Rake validates shape and read-only-ness, not
  intent; an expression can still be expensive. Use limits and cancellation.
- DuckDB filesystem access is locked down after the instance starts. DuckDB may
  read only the configured `allowedDirectories` (the OS temporary directory by
  default, plus the engine `tempDirectory` and the database directory when set).
  `enable_external_access` is then disabled for the instance lifetime, so table
  functions such as `read_csv_auto`, `read_text`, `read_blob`, and `glob` cannot
  reach other files. A blocked access fails with `RAKE_QUERY_FAILED`. This is
  filesystem confinement, not an OS sandbox: trusted SQL can still read any file
  inside an allowed directory. Pass the query service's `tempRoot` as the
  engine's `allowedDirectories` to narrow access to a private staging root.

## Type handling

- CSV columns are inferred by DuckDB from a sample (`sample_size`, default
  20,480) unless `allVarchar` is set. Inference can differ from the whole file
  if types change later; this is a documented engine limit.
- Ragged CSV rows are preserved, not dropped: `read_csv_auto` runs with
  `null_padding = true`, so a short row gets `NULL` for its missing columns and
  a long row keeps surplus columns as `columnN`. The CSV scan is serialized
  (`parallel = false`) because DuckDB rejects `null_padding` combined with
  quoted newlines; valid multi-line fields still parse.
- JSON arrays and newline-delimited JSON are inferred by DuckDB. Nested arrays
  and objects are returned as JavaScript values.
- Result values are DuckDB's: `INTEGER` → `number`, `BIGINT` → `bigint`,
  `DECIMAL` → `number` or string depending on the engine, `DATE`/`TIMESTAMP` →
  `Date`, `BLOB` → `Uint8Array`. JSON numeric fields may arrive as `string` or
  `bigint` depending on inference.
- `QueryResult.columns` reports the engine type name for diagnostics; it is not
  a normalized Rake type system.

## Errors

| Code | Meaning |
| --- | --- |
| `RAKE_QUERY_INVALID` | Invalid dataset descriptor, SQL shape, parameter, option, or engine configuration |
| `RAKE_QUERY_FAILED` | Table registration or query execution failed in the engine |
| `RAKE_STAGING_FAILED` | Reading from the connector or writing the staged file failed |
| `RAKE_LIMIT_EXCEEDED` | A staging or result-row bound was exceeded |
| `RAKE_ABORTED` | Caller abort or service close interrupted the work |
| `RAKE_RUNTIME_CLOSED` | The service or engine was used after `close()` |

Engine registration, execution, and SQL parse/plan failures can include a
`context.detail` summary. It is single-line, bounded to 300 characters, takes
only the first meaningful line of the underlying engine message, and removes
paths, URLs, credential-like assignments, control characters, and stack
frames. The `@rake/query` `safeErrorDetail` helper implements this policy and is
used by both the query service and the DuckDB adapter. Outer messages and
codes are unchanged; the raw cause is never serialized or printed by the CLI.

## Limitations (explicit)

- **Datasets are staged by default.** Direct local scans are opt-in and limited
  to absolute files inside `directScan.allowedDirectories`. Disk usage for
  staged and scan datasets is bounded but nonzero.
- **Pushdown is caller-described, not planned.** Rake does not parse SQL to
  derive a projection or predicate, does not rewrite the query, and cannot prove
  that a descriptor is sufficient for the caller's intended result. Only
  PostgreSQL currently advertises `dataset.scan`; the descriptor covers one
  relation with a simple `AND` conjunction. `OR`, nulls, `IN`, `LIKE`,
  functions, joins, aggregates, and window functions are evaluated locally over
  staged or scan output.
- **Formats:** CSV, JSON arrays, and newline-delimited JSON only. Parquet and
  other formats are not advertised.
- **Federation is local, not distributed.** Cross-source joins operate on staged
  copies or connector scan output, never on a distributed execution plan. There
  is no join pushdown, cross-source transaction, or consistency guarantee across
  sources.
- **Engine extension auto-install/auto-load is disabled.** Built-in CSV and JSON
  readers work; anything requiring another extension does not.
- **No query timeout of its own.** Use `AbortSignal` deadlines.
- **No schema registry or type normalization** across sources.
- **No query cache, pooling, or parallel execution.** One engine connection per
  service, queries serialized.
- **CSV scans are single-threaded.** `parallel = false` is required to combine
  ragged-row padding with quoted newlines. Correctness is preserved at the cost
  of DuckDB's parallel CSV throughput; JSON and SQL operators still use the
  configured DuckDB threads.
