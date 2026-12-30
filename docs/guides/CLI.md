# Using the Rake CLI

The `rake-cli` package is a thin command-line front end over the embedded
runtime, the official connectors, and the optional DuckDB query engine. It is
not a separate control plane: every command runs in-process, connects directly,
and exits.

## Install and run

From npm:

```bash
npm install --global rake-cli
rake --help
```

Or without a global install:

```bash
npx rake-cli --help
```

From this repository:

```bash
pnpm install
pnpm build
node packages/cli/bin/rake.mjs --help
```

The package exposes a `rake` bin. Inside the workspace you can also run it
through pnpm, for example `pnpm --filter rake-cli start -- --help`.

## Commands

### Discovery

```bash
rake connectors list [--json]
rake connectors inspect --id filesystem [--json]
```

`connectors list` prints every connector compiled into the CLI, plus any plugins
loaded for this invocation. `inspect` adds the operation descriptions, required
capabilities, and the JSON Schema for the connector configuration. Built-in
connectors are an allow-list in code; a configuration file cannot name a
connector package to load.

### Connector plugins

```bash
rake connectors list --plugin ./my-connector/dist/index.js
rake run --config rake.json --source custom --operation ping \
  --plugin ./my-connector/dist/index.js
```

`--plugin <module>` is repeatable and may be a package name, absolute path,
relative path (resolved against the working directory), or `file:` URL. The
module is imported only because the operator passed it on the command line; the
flag is both the request and the allow-list. Configuration files cannot add
plugins. The module must export a connector factory as the named export
`connector`. A plugin may not replace a built-in connector id.

Importing a module executes its code with the host's privileges; `--plugin` is
not a sandbox. Load only trusted modules. See
[BUILD-A-CONNECTOR.md](BUILD-A-CONNECTOR.md).

### Configuration

```bash
rake config validate --config rake.json [--json]
```

Validation parses a strict JSON document, checks the connector allow-list,
validates each source's configuration through its connector, and reports secret
references. It does **not** connect.

A configuration file looks like this:

```json
{
  "connectors": ["filesystem"],
  "sources": {
    "data": {
      "connector": "filesystem",
      "config": { "root": "./data" }
    }
  },
  "secrets": {
    "db-password": { "env": "RAKE_DB_PASSWORD" }
  },
  "defaultTimeoutMs": 30000
}
```

- Unknown properties are rejected rather than ignored.
- `connectors` defaults to every allow-listed connector.
- `secrets` maps connector secret references to environment variable names.
  Values are read from the environment only; they are never stored in the file
  or printed.
- Paths inside connector configs are interpreted by the connector, not the CLI.
  A filesystem `root` is relative to the process working directory unless it is
  absolute.

### Sources

```bash
rake sources list --config rake.json [--json]
rake sources health --config rake.json [--source data] [--json]
```

`list` reports configured sources, their actual capabilities, and operations. It
opens connector instances but does not connect. `health` connects and reports
`healthy`, `degraded`, or `unhealthy`; the command exits non-zero if any checked
source is not healthy.

### Operations

```bash
rake run --config rake.json --source data --operation list \
  --input '{"path":"."}'

rake run --config rake.json --source data --operation read \
  --input '{"path":"people.csv"}' --stream --max-items 100

rake run --config rake.json --source warehouse --operation schema \
  --input '{"schema":"public","table":"accounts"}'

rake run --config rake.json --source data --operation write \
  --input '{"path":"generated/report.csv","data":"id,amount\n1,10\n","createParents":true}'

rake run --config rake.json --source data --operation delete \
  --input '{"path":"generated","recursive":true}'
```

Storage `write` takes a JSON-safe string payload: UTF-8 text by default, or
`"encoding":"base64"` for binary content. It is atomic by default and refuses to
replace an existing file unless `"overwrite":true` is set.

- Input is JSON from `--input`, `--input-file`, or `--input -` (stdin). Inputs
  are bounded to 1 MiB.
- `execute` output is one JSON value.
- `--stream` writes one JSON line per item and enforces `--max-items` (default
  1,000; maximum 1,000,000). Byte chunks are printed as
  `{"type":"bytes","base64":"..."}`.
- The operation must be advertised as streaming to use `--stream`.
- `--timeout-ms` applies a deadline to the invocation.

### Queries

```bash
rake query --config rake.json \
  --dataset people=data:people.csv:csv \
  --sql 'SELECT team, count(*) AS n FROM people WHERE team = ? GROUP BY team' \
  --param '"platform"'
```

Dataset syntax is `table=source:path[:format]`, where `format` is `csv`, `json`,
or `jsonl` (default `csv`). Paths are relative to the source root. SQL can come
from `--sql` or `--sql-file`. Positional `?` placeholders are bound left to
right by `--param`; each value is parsed as JSON when possible, otherwise
treated as a string.

Rows are written as JSON Lines on stdout and the `columns=`/`rows` diagnostics
go to stderr, so stdout can be piped directly. Big integers are serialized as
strings and binary values as `{"type":"bytes","base64":"..."}`. `--explain`
writes the engine plan to stdout instead of rows and a one-line summary to
stderr.

`--timeout-ms <n>` bounds the whole query invocation (`1`..`86400000` ms),
including plugin loading, configuration and runtime setup, staging, execution,
and row streaming. When the deadline expires, the CLI aborts active staging or
engine work cooperatively through the query service's `AbortSignal`, removes
its private staging directory, stops emitting rows, and reports `RAKE_TIMEOUT`
with exit code `1`. Rows already streamed to stdout remain; no error text is
written to stdout. An external `Ctrl+C` still reports `RAKE_ABORTED` with exit
code `130`.

#### File dataset descriptors

`--dataset` exposes only path and format. For CSV/JSON parse options, a
per-dataset byte limit, or a descriptor-declared direct path, use the
repeatable `--file-dataset <table=source:descriptor-file>` option. The JSON
file is resolved against the working directory and bounded to 1 MiB:

```json
{
  "path": "people.csv",
  "format": "csv",
  "csv": { "delimiter": ";", "header": false },
  "maxBytes": 1048576
}
```

`path` is required. Accepted properties are `path`, `format` (`csv`, `json`,
or `jsonl`; default `csv`), `csv`, `json`, `maxBytes`, and `directPath`. `csv`
accepts `header`, `delimiter`, `quote`, `escape`, `nullString`, `allVarchar`,
and `sampleSize`; `json` accepts `format` (`auto`, `array`,
`newline_delimited`) and `maximumObjectSize`. Unknown properties, non-object
options, options for the wrong format, values with the wrong type, and an
invalid `directPath` fail with `RAKE_QUERY_INVALID` before any staging or
engine query. Malformed descriptor JSON fails with `RAKE_INVALID_INPUT`; a
missing or oversized descriptor file fails with `RAKE_CONFIG_INVALID` or
`RAKE_LIMIT_EXCEEDED`. `maxBytes` can lower but never raise the service's
per-dataset byte limit.

A descriptor with an absolute `directPath` is read in place under the same
`--direct-root` rules as `--direct-dataset`; `--direct-root` is required, and a
root without a direct dataset is rejected. For a direct descriptor `path` is
still required by the library contract; set it to the same absolute file path.

#### Connector scan datasets

A connector scan dataset is declared explicitly with a repeatable
`--scan-dataset <table=source:descriptor-file>` option. The JSON file contains
the normalized scan descriptor:

```json
{
  "table": "orders",
  "columns": ["person_id", "amount"],
  "where": [{ "column": "amount", "op": ">=", "value": 6 }],
  "maxRows": 100000
}
```

```bash
rake query --config rake.json \
  --dataset owners=data:owners.csv:csv \
  --scan-dataset orders=warehouse:scan-orders.json \
  --sql 'SELECT o.owner, sum(p.amount) AS total FROM owners o JOIN orders p ON p.person_id = o.id GROUP BY o.owner ORDER BY total DESC'
```

The descriptor path is resolved against the working directory and the file is
bounded to 1 MiB. `--scan-dataset` can be repeated and mixed with `--dataset`.
The parsed JSON is passed unchanged to the source's `scan` operation and
validated by `rake-query` before any connector call, with the same strict rules
as `QueryDataset.scan` (only `schema`, `table`, `columns`, `where`, and
`maxRows`; bounded identifiers, columns, predicates, and rows). The source must
advertise `dataset.scan`; there is no fallback to `read` if `scan` is missing or
fails. The descriptor is caller-supplied: Rake does not parse SQL to derive
projections or predicates.

Malformed descriptor JSON fails with `RAKE_INVALID_INPUT`; a missing or
oversized descriptor file fails with `RAKE_CONFIG_INVALID` or
`RAKE_LIMIT_EXCEEDED`; an invalid descriptor shape fails with
`RAKE_QUERY_INVALID`. Plan diagnostics report `pushdown` when every dataset is a
scan, and `staged-scan` for file datasets or mixed queries; the library plan
records each dataset's own strategy.

#### Direct local file scans

File datasets are staged by default. To read a local file in place, declare it
with `--direct-dataset <table=source:absolute-file[:format]>` and allow its
directory with one or more repeatable `--direct-root <absolute-dir>` flags:

```bash
rake query --config rake.json \
  --direct-root /srv/data \
  --direct-dataset people=data:/srv/data/people.csv:csv \
  --sql 'SELECT team, count(*) AS n FROM people GROUP BY team'
```

- Both flags are explicit: a direct dataset (from `--direct-dataset` or a
  `--file-dataset` descriptor with `directPath`) without `--direct-root`, or a
  `--direct-root` with no direct dataset, fails with `RAKE_INVALID_INPUT`.
- Direct file and root paths must be absolute. Malformed specs and relative
  paths fail with `RAKE_INVALID_INPUT`.
- `rake-query` resolves the file and allowed roots through `realpath`; the file
  must exist, be a regular file, resolve inside an allowed root, and fit the
  per-dataset byte limit (256 MiB by default). Symlink escapes, missing files,
  directories, and missing roots fail with `RAKE_QUERY_INVALID`; oversized
  files fail with `RAKE_LIMIT_EXCEEDED`.
- The same root list is passed to both the query service policy and DuckDB's
  `allowedDirectories`; the CLI never widens either. When all datasets are
  direct, the plan strategy is `direct-scan`; mixed queries report
  `staged-scan` overall and each dataset's own strategy in the library plan.
- A direct dataset skips the connector's `read` operation and staging. `source`
  still names a configured source, but the caller asserts that the local file
  is the same data the source would return; Rake cannot verify
  connector-specific semantics.

Query staging and scanning have the same bounds and private per-run staging
directory as `rake-query`. Direct datasets are read in place only when
explicitly declared with `--direct-dataset` (or a file descriptor containing
`directPath`) and `--direct-root`, and the DuckDB allow-list is never widened
beyond the staging directory and those roots. The CLI has no automatic SQL
planning or SQL-derived pushdown: scan datasets exist only when declared with
`--scan-dataset`. See
[QUERY-ENGINE.md](../architecture/QUERY-ENGINE.md).

## Exit codes and errors

| Code | Meaning |
| --- | --- |
| `0` | Success |
| `1` | Runtime, connector, query, or configuration error |
| `2` | Usage error |
| `130` | Interrupted by `Ctrl+C` |

Errors are printed to stderr as one JSON object with a stable `code`, a
`message`, and optional `context`. When a connector fails during connect with a
typed `RakeError`, `context.causeCode` carries that stable code (for example
`RAKE_CONFIG_INVALID` for an unavailable secret) so configuration problems are
distinguishable from an unreachable server; the cause message and secret values
are never printed. Query failures from the engine can include
`context.detail`, a single-line redacted summary of at most 300 characters
(for example `Invalid Input Error: Error when sniffing file "<path>".` or
`Parser Error: syntax error at or near "WHERE"`); paths, URLs, credentials, and
stack frames are not included. Unexpected failures are reduced to
`CLI_INTERNAL_ERROR` so internal details and secrets are not leaked.

`Ctrl+C` aborts the in-flight operation through the runtime's `AbortSignal`
plumbing and then exits with `130`. A CLI-owned query deadline
(`rake query --timeout-ms`) is reported as `RAKE_TIMEOUT` with exit code `1`,
and cleanup still closes the result, service, runtime, and staging directory.

## Limits and non-goals

- No isolated execution provider command. The CLI does not start child workers.
- No scheduler, queue, server mode, or remote execution.
- No OpenAPI discovery, GraphQL, or dedicated write subcommand. Storage writes
  and deletes go through `rake run --operation write|delete` like any other
  operation. PostgreSQL `schema` is available through
  `rake run --operation schema`; there is no dedicated CLI subcommand.
- No automatic SQL planning: scan datasets require an explicit
  `--scan-dataset` descriptor file, and Rake never derives projections or
  predicates from SQL.
- No implicit direct scans: local files are staged unless `--direct-dataset` is
  paired with an explicit `--direct-root`.
- No configuration includes, environment interpolation, or implicit connector
  loading. Connector plugins are loaded only from explicit `--plugin` flags.
- No colour or table formatting: output is stable text or JSON.
