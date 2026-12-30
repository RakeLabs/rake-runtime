<p align="center">
  <img src="./docs/assets/banner.svg" alt="Rake Runtime — One runtime for all your data. Connect, query, process, execute." width="100%" />
</p>

<p align="center">
  <a href="https://github.com/RakeLabs/rake-runtime/actions/workflows/ci.yml">
    <img src="https://github.com/RakeLabs/rake-runtime/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI status" />
  </a>
  <a href="https://www.npmjs.com/package/rake-runtime">
    <img src="https://img.shields.io/npm/v/rake-runtime?style=flat-square&amp;color=22c55e" alt="npm version" />
  </a>
  <a href="./LICENSE">
    <img src="https://img.shields.io/badge/license-Apache--2.0-0f172a?style=flat-square" alt="License: Apache-2.0" />
  </a>
  <img src="https://img.shields.io/badge/Node.js-22%2B-0f172a?style=flat-square&amp;logo=nodedotjs&amp;logoColor=5FA04E" alt="Node.js 22 or newer" />
  <img src="https://img.shields.io/badge/TypeScript-strict-3178C6?style=flat-square&amp;logo=typescript&amp;logoColor=white" alt="Strict TypeScript" />
</p>

<p align="center">
  <strong>One runtime for all your data.</strong><br />
  An open-source, embeddable <strong>Universal Data Runtime</strong> for TypeScript and Node.js.<br />
  Connect. Query. Process. Execute.
</p>

> [!IMPORTANT]
> **Version 0.1.0 is the first public release; the API is still pre-1.0.**
> Rake Runtime implements a real, tested vertical slice across its documented
> scope, published on npm as `rake-*` packages. See
> [Implementation Status](./docs/implementation/STATUS.md) for verified
> capabilities, evidence, and known limitations before depending on it.

## Why Rake Runtime

Rake Runtime gives TypeScript teams **one consistent foundation for working with
heterogeneous data** — without turning every source into a fake database,
without a mandatory hosted platform, and without hiding what happens under the
hood.

- **One architecture, many systems.** Files, SFTP, PostgreSQL, and REST APIs all
  plug into the same runtime through a typed connector contract. Add a connector
  once; use it from embedded code, streaming pipelines, SQL queries, and the CLI.
- **Capabilities over assumptions.** Each source advertises exactly what it can
  do. The runtime validates capabilities before dispatch and never pretends a
  file share is a database or an API is a table.
- **Streaming-first by design.** Reads, rows, HTTP pages, queries, and flow
  stages are lazy and bounded. Backpressure, cancellation, deadlines, and
  deterministic cleanup are part of the contract — not afterthoughts.
- **Safe defaults with explicit escape hatches.** Root-confined paths, mandatory
  SFTP host-key verification, origin-bounded REST requests, bound SQL
  parameters, secret references, redacted errors, and byte/row limits ship in
  the box.
- **Engine-agnostic querying.** SQL is a layered capability, not a core
  assumption. The query service owns validation, staged limits, plan reporting,
  and cleanup; DuckDB is an optional adapter in its own package.
- **Boring, inspectable operations.** No global registry, no hidden plugin
  discovery, no code-from-input execution, no implicit network access. Every
  boundary is an explicit decision.

Rake is **not** a database, database server, ORM, warehouse, hosted platform, or
mandatory SaaS product. It is the embeddable runtime layer that works with the
systems you already run.

## Architecture

<p align="center">
  <img src="./docs/assets/architecture.svg" alt="Rake Runtime architecture: application code and CLI above the Rake runtime and processing packages, a connector SDK contract, and official filesystem, SFTP, PostgreSQL, and REST connectors." width="100%" />
</p>

The architecture is intentionally small at the center and strict at the edges:

- **`rake-runtime`** owns named sources, connector registration, lazy or eager
  connection, lifecycle rollback, capability-gated dispatch, cancellation,
  deadlines, and idempotent close.
- **`rake-connector-sdk`** defines manifests, API-version checks, capabilities,
  operations, typed contexts, stable `RakeError` codes, redaction, and the
  connector conformance kit.
- **Official connectors** implement native operations and depend only on the
  SDK. They never import core.
- **`rake-query`, `rake-flow`, and `rake-execution`** add optional processing
  capabilities without bloating the runtime core. DuckDB is isolated behind
  the optional `rake-query-duckdb` adapter.
- **`rake-cli`** exposes the same runtime as a one-shot command-line tool with
  strict configuration and explicitly loaded plugins.

See [Architecture Overview](./docs/architecture/OVERVIEW.md) for layer,
dependency, lifecycle, and failure-handling details.

## Quick start

**Requirements:** Node.js 22 or newer. pnpm 12 is only needed to build this
repository.

### Install from npm

```bash
npm install rake-runtime rake-connector-filesystem rake-query rake-query-duckdb
```

The CLI is published separately:

```bash
npm install --global rake-cli
rake --help
```

### Work from the repository

```bash
git clone https://github.com/RakeLabs/rake-runtime.git
cd rake-runtime
pnpm install
pnpm build
```

### Run your first query

This embedded example registers the local filesystem connector, streams a CSV
through a private staging directory, and runs SQL through the optional DuckDB
adapter:

```ts
import { Rake } from "rake-runtime";
import { filesystemConnector } from "rake-connector-filesystem";
import { createQueryService } from "rake-query";
import { createDuckDBQueryEngine } from "rake-query-duckdb";

const rake = await Rake.create({
  connectors: [filesystemConnector],
  sources: {
    local: {
      connector: "filesystem",
      config: { root: "./data" },
    },
  },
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
    "SELECT team, count(*) AS n FROM people GROUP BY team ORDER BY n DESC",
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

A complete runnable version lives in
[`examples/file-query`](./examples/file-query).

### Try the CLI

```bash
rake connectors list
rake config validate --config rake.json
rake run --config rake.json --source data \
  --operation list --input '{"path":"."}'
rake query --config rake.json \
  --dataset people=data:people.csv:csv \
  --sql 'SELECT team, count(*) AS n FROM people GROUP BY team'
```

The CLI emits JSON or JSON Lines, returns stable JSON error codes, resolves
secrets from environment variables named in the config, bounds queries with
`--timeout-ms` (`RAKE_TIMEOUT`, distinct from `RAKE_ABORTED`), and loads
external connectors only from explicit repeatable `--plugin` flags. See the
[CLI Guide](./docs/guides/CLI.md).

## SQL over heterogeneous data — with honest plans

<p align="center">
  <img src="./docs/assets/query-strategies.svg" alt="Three query dataset strategies: staged scan for all readable sources, opt-in direct scan for allowed local directories, and caller-described pushdown through a connector's normalized scan descriptor." width="100%" />
</p>

Every query dataset reports exactly how it was accessed:

| Strategy | When it runs | What Rake does |
| --- | --- | --- |
| `staged-scan` | Default for readable sources | Streams bytes through the connector `read` operation into a private per-query directory, then scans locally. |
| `direct-scan` | Opt-in local files inside an allowed directory | Validates `realpath` containment, regular-file type, and byte limits, then lets DuckDB read the file in place. |
| `pushdown` | Caller supplies a normalized connector scan descriptor | Calls a connector advertising `dataset.scan` (currently PostgreSQL), applies projection and simple `AND` predicates with bound values, stages JSON Lines, and runs the full SQL locally. |

The query service is engine-agnostic and owns validation, per-dataset and total
staging bounds, cancellation, plan metadata, and guaranteed cleanup. The
DuckDB adapter accepts one parameterized read-only `SELECT`, streams rows lazily,
and keeps its native dependency out of `rake-runtime` and `rake-query`.

**Honest boundaries:** Rake does not parse SQL to derive projections or
predicates, does not push joins or aggregates into sources, and does not claim
distributed federation. `OR`, `IN`, `LIKE`, functions, joins, and aggregates
are evaluated locally over staged or scan output. See the
[Query Engine Guide](./docs/architecture/QUERY-ENGINE.md) for limits, type
inference behavior, and error codes.

## Connectors

| Connector | Package | Native operations | Built-in guardrails |
| --- | --- | --- | --- |
| **Filesystem** | `rake-connector-filesystem` | `list`, `stat`, streamed `read`, `write`, `delete` | Root confinement, traversal defense, fail-closed symlink policy, entry/byte limits, atomic replace |
| **SFTP** | `rake-connector-sftp` | `list`, `stat`, streamed `read`, `write`, `delete` | Mandatory host-key verification (pinned keys, SHA256 fingerprints, or `known_hosts`), remote-root confinement, secret references, byte/entry limits |
| **PostgreSQL** | `rake-connector-postgres` | streamed `query`, validated `scan`, `execute`, bounded `transaction`, bounded `schema` | Pooled connections, bound parameters always, server/client timeouts, row limits, cursor cancellation, secret references |
| **REST** | `rake-connector-rest` | `request`, streamed `paginate` | Base-URL and path-prefix policy, opt-in plain HTTP/mutating methods/redirects, secret-reference auth, bounded request/response sizes and pages |

SFTP configuration is rejected before connecting unless trusted host material
is supplied; verification cannot be disabled. REST requests never leave the
configured base URL or optional path prefixes, and mutating methods are opt-in.
PostgreSQL `query` streams through a cursor; `execute` is explicitly documented
as buffered and bounded, not a large-read path.

```ts
import { postgresConnector, queryPostgres } from "rake-connector-postgres";

const rake = await Rake.create({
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
  secrets: { get: (reference) => keychain.read(reference) },
});

for await (const row of queryPostgres(rake.source("warehouse"), {
  sql: "SELECT id, name FROM accounts WHERE id >= $1 ORDER BY id",
  params: [100],
})) {
  console.log(row);
}
```

## Streaming flows and execution

**`rake-flow`** adds lazy, pull-based transforms over any `AsyncIterable`:

```ts
import { batch, filter, map, writeToSink } from "rake-flow";

await writeToSink(
  batch(
    map(filter(readRecords(), (record) => record.active), enrich, { concurrency: 4 }),
    500,
  ),
  {
    write: (items) => store.writeAll(items),
    close: () => store.flush(),
  },
);
```

- `map` preserves order with bounded concurrency; `filter`, `flatMap`,
  `validate`, and `batch` compose into pipelines.
- `writeToSink` closes the sink exactly once, stops before pulling upstream when
  already aborted, and preserves the original failure if cleanup also fails.

**`rake-execution`** provides one request/event/result contract behind
interchangeable providers:

- **Embedded provider:** explicit handler registry; no `eval`, dynamic import,
  or code-from-input path.
- **Isolated provider:** one operator-supplied child process per execution over
  a strict NDJSON protocol with version negotiation, bounded messages,
  deadlines, cancellation, and guaranteed termination.
- **Remote provider:** designed only, not implemented.

The isolated provider provides **process and failure separation, not a security
sandbox**: workers inherit the parent environment, filesystem, and network. See
[Flow](./docs/architecture/FLOW.md) and
[Execution Model](./docs/architecture/EXECUTION-MODEL.md).

## Security and reliability

Security boundaries and failure behavior are part of the public design, not
optional add-ons:

- **Path confinement** for filesystem and SFTP operations, including traversal
  defense, symlink policy, and canonical remote roots.
- **Host-key verification cannot be disabled** for SFTP; pinned keys,
  fingerprints, and bounded `known_hosts` files are supported. Host certificates
  (`@cert-authority`) are not supported by the current transport.
- **REST is a policy boundary**, not a general-purpose network proxy. Configure
  narrow base URLs and path prefixes; cross-origin redirects and pagination
  links are rejected.
- **Secrets are references** resolved through the runtime provider; resolved
  values are never logged or copied into error context.
- **Boundaries are enforced everywhere:** byte limits, row limits, stream item
  bounds, staging limits, timeouts, and cooperative cancellation.
- **Cleanup is deterministic:** failed initialization rolls back, partial
  failure closes created instances, and `close()` is idempotent.
- **Structured, redacted errors:** stable `RakeError` codes with conservative
  context redaction for sensitive fields.
- **No implicit code loading:** connectors are registered explicitly; the CLI
  plugin flags are the allow-list; configuration files cannot import modules.

Report suspected vulnerabilities according to the
[Security Policy](./SECURITY.md).

## Packages

| Package | Responsibility |
| --- | --- |
| [`rake-connector-sdk`](https://www.npmjs.com/package/rake-connector-sdk) | Connector contract, manifests, capabilities, contexts, errors, redaction, conformance kit |
| [`rake-runtime`](https://www.npmjs.com/package/rake-runtime) | Embedded runtime: source registry, lifecycle, capability-gated dispatch, cancellation, plugins |
| [`rake-connector-filesystem`](https://www.npmjs.com/package/rake-connector-filesystem) | Root-confined local filesystem operations |
| [`rake-connector-sftp`](https://www.npmjs.com/package/rake-connector-sftp) | Root-confined SFTP operations with mandatory host-key verification |
| [`rake-connector-postgres`](https://www.npmjs.com/package/rake-connector-postgres) | Pooled PostgreSQL operations with streamed queries and validated scan descriptors |
| [`rake-connector-rest`](https://www.npmjs.com/package/rake-connector-rest) | Policy-bounded REST requests and streamed pagination |
| [`rake-query`](https://www.npmjs.com/package/rake-query) | Engine-agnostic query service: validation, bounded staging, plans, cancellation, cleanup |
| [`rake-query-duckdb`](https://www.npmjs.com/package/rake-query-duckdb) | Optional DuckDB adapter for `rake-query` |
| [`rake-flow`](https://www.npmjs.com/package/rake-flow) | Lazy, bounded streaming transforms and sink writing |
| [`rake-execution`](https://www.npmjs.com/package/rake-execution) | Embedded and isolated execution providers behind one contract |
| [`rake-cli`](https://www.npmjs.com/package/rake-cli) | One-shot command-line discovery, config validation, operations, and SQL |

All eleven packages are published publicly on npm at version `0.1.0` as
unscoped `rake-*` packages.

## Examples

Every example uses synthetic data, runs offline after `pnpm install && pnpm build`,
and has its own README:

| Example | Demonstrates | Run |
| --- | --- | --- |
| [`filesystem-list`](./examples/filesystem-list) | Runtime creation, recursive listing, bounded file streaming | `pnpm --filter rake-example-filesystem-list start` |
| [`file-query`](./examples/file-query) | SQL join across local CSV and JSONL, optional SFTP dataset | `pnpm --filter rake-example-file-query start` |
| [`postgres-scan-query`](./examples/postgres-scan-query) | Caller-described PostgreSQL scan joined with local CSV, offline fallback | `pnpm --filter rake-example-postgres-scan-query start` |
| [`flow-execution`](./examples/flow-execution) | Bounded flow transforms, embedded and isolated execution providers | `pnpm --filter rake-example-flow-execution start` |
| [`cli`](./examples/cli) | Config validation, source listing, and SQL aggregation through the CLI | `pnpm --filter rake-example-cli start` |

## Documentation

| Start here | Go deeper |
| --- | --- |
| [Getting Started](./docs/guides/GETTING-STARTED.md) | [Architecture Overview](./docs/architecture/OVERVIEW.md) |
| [CLI Guide](./docs/guides/CLI.md) | [Query Engine](./docs/architecture/QUERY-ENGINE.md) |
| [Connector Spec](./docs/architecture/CONNECTOR-SPEC.md) | [Flow Pipelines](./docs/architecture/FLOW.md) |
| [Build a Connector](./docs/guides/BUILD-A-CONNECTOR.md) | [Execution Model](./docs/architecture/EXECUTION-MODEL.md) |
| [Implementation Status](./docs/implementation/STATUS.md) | [Roadmap](./docs/implementation/ROADMAP.md) |
| [API Stability](./docs/API-STABILITY.md) | [Publishing Process](./docs/guides/PUBLISHING.md) |
| [Security Policy](./SECURITY.md) | [Changelog](./CHANGELOG.md) |

## Development and quality

Rake Runtime uses strict TypeScript, pnpm workspaces, Biome, Vitest, and a
fail-closed CI setup:

```bash
pnpm install
pnpm check          # format, lint, typecheck, unit tests, build
pnpm test:coverage  # coverage gates over packages/*/src
pnpm test:integration
```

- **Tests:** 41 unit test files / 504 tests passing, with enforced coverage
  floors of 78% statements, 73% branches, 76% functions, and 78% lines.
- **Integration coverage:** built-CLI subprocess tests, example execution,
  packaging/consumer imports, loopback HTTP and SSH/SFTP servers, DuckDB query
  strategies, and env-gated live PostgreSQL, SFTP, and public REST suites.
- **CI matrix:** format, lint, typecheck, unit tests, build, integration tests,
  coverage, dependency audit, and live PostgreSQL integration across Linux
  (Node 22 and 24), Windows (Node 24), and macOS (Node 24).
- **Security automation:** CodeQL and Dependabot are configured in `.github/`.

Latest verified command results and known limitations live in
[Implementation Status](./docs/implementation/STATUS.md). CI workflows run on
GitHub Actions:
[`RakeLabs/rake-runtime/actions`](https://github.com/RakeLabs/rake-runtime/actions).

DuckDB ships prebuilt native binaries for Windows, macOS, and Linux on
x64/arm64 (glibc and musl); no C++ toolchain is required.

## Current scope and roadmap

**Implemented and tested:** connector SDK and runtime, filesystem, SFTP,
PostgreSQL, and REST connectors, staged/direct/pushdown query service with the
DuckDB adapter, streaming flows, embedded and isolated execution providers, CLI,
examples, and the documentation in this repository.

**Deliberately not in this release:**

- A database server, storage engine, warehouse, scheduler, orchestration
  platform, hosted control plane, or mandatory account system.
- A visual no-code builder, plugin marketplace, or automatic plugin discovery.
- Automatic SQL planning, SQL-derived scan descriptors, join/aggregate
  pushdown, distributed federation, or Parquet support.
- Hardened sandboxing of untrusted workers; the isolated provider is process
  separation only.
- Remote execution (protocol design only), SFTP host certificates, or OpenAPI
  and MCP adapters.
- Hundreds of connectors before the SDK and API stability policy mature.

The project is pre-1.0; see [API Stability](./docs/API-STABILITY.md) and the
[Roadmap](./docs/implementation/ROADMAP.md).

## Contributing

Contributions, bug reports, and design feedback are welcome.

- Read [CONTRIBUTING.md](./CONTRIBUTING.md) for repository conventions,
  dependency rules, and the connector authoring workflow.
- Run `pnpm check` before opening a pull request.
- Keep tests deterministic and use **synthetic data only**; never commit real
  credentials or personal data.
- Preserve documented security boundaries and honest capability claims.

If Rake Runtime is useful to you, consider starring the repository or sharing
feedback on the architecture and developer experience.

## License

Apache-2.0. See [LICENSE](./LICENSE).
