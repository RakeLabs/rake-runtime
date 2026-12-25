# Architecture Overview

Rake Runtime is a layered, embeddable framework. The core is small; optional
capabilities live in separate packages.

## Layers

```mermaid
flowchart TD
  app["Application code"]

  subgraph adapters["Adapters (future)"]
    cli["CLI"]
    rest["REST / OpenAPI"]
    mcp["MCP"]
  end

  subgraph runtime["@rake/core"]
    registry["Source registry"]
    lifecycle["Lifecycle + cleanup"]
    dispatch["Capability-gated dispatch"]
    ctx["Contexts: cancellation, deadline, logging, secrets"]
  end

  subgraph sdk["@rake/connector-sdk"]
    manifest["Manifest + API version"]
    caps["Capabilities + operations"]
    errors["Error taxonomy + redaction"]
    conformance["Conformance kit"]
  end

  subgraph connectors["Connectors"]
    fs["filesystem"]
    sftp["sftp"]
    pg["postgres"]
    api["rest"]
  end

  app --> runtime
  adapters --> runtime
  runtime --> sdk
  connectors --> sdk
  runtime -.->|"factory.create"| connectors
```

The dashed edge is the only runtime-to-connector direction: the runtime creates
and drives instances through the SDK contract. Connector packages never import
`@rake/core`.

## Implemented today

| Layer | Package | Contents |
| --- | --- | --- |
| SDK | `@rake/connector-sdk` | Manifest validation, capability helpers, contexts, `RakeError`, redaction, `defineConnector`, `runConnectorConformance` |
| Runtime | `@rake/core` | `Rake.create`, `Rake.source`, capability checks, lazy/eager connect, deadlines, cancellation, idempotent close |
| Connector | `@rake/connector-filesystem` | `list`, `stat`, streamed `read`, `write`, `delete`; root confinement; symlink policy; byte and entry limits; atomic replace |
| Connector | `@rake/connector-sftp` | `list`, `stat`, streamed `read`, `write`, `delete`; mandatory host-key verification including `known_hosts`; secret references; remote-root confinement; symlink policy; byte and entry limits; atomic replace |
| Connector | `@rake/connector-postgres` | Streamed parameterized `query`, validated `scan` projection/predicate pushdown, `execute`, bounded `transaction`, bounded `schema` introspection; pooled connections; server/client timeouts; row limits; cancellation |
| Connector | `@rake/connector-rest` | `request`, streamed `paginate`; base-URL and path policy; opt-in methods/HTTP/redirects; secret-reference auth; response/request size limits |
| Query | `@rake/query` | Parameterized SQL over staged, direct-scanned, or caller-described pushdown datasets; bounded staging; streamed rows; strategy plan metadata; cancellation; guaranteed cleanup |
| Query engine | `@rake/query-duckdb` | Optional DuckDB adapter: views over staged CSV/JSON/JSONL, read-only single-statement guard, streamed results, interrupt-based cancellation |
| Flow | `@rake/flow` | Lazy, pull-based, cancellable transforms: `map` with bounded concurrency, `filter`, `flatMap`, `validate`, `batch`, `pipeline`, `writeToSink` |
| Execution | `@rake/execution` | One request/event/result contract; embedded handler registry and one-child-per-run isolated provider over a strict NDJSON protocol |
| CLI | `@rake/cli` | Allow-listed connector discovery, strict config validation, source inspection and health, operation execution, and SQL queries with JSON output |

## Target but not implemented

- Automatic SQL planning for pushdown: deriving scan descriptors from SQL,
  unsupported-shape fallback, and fallback notes. Callers currently declare
  `QueryDataset.scan` explicitly.
- Remote execution (designed in `EXECUTION-MODEL.md`, not implemented).
- Hardened sandboxing of untrusted isolated workers; child processes provide
  process/failure separation only.
- Flow scheduling, stateful windows, retries, and persistence.
- Join, aggregate, distributed, or cross-database SQL pushdown. One local SQL
  query may join staged, direct-scanned, and explicitly described pushdown
  datasets.
- REST OpenAPI discovery, retries, and streaming request/response bodies.
- Optional OpenAPI and MCP adapters (evaluated but not implemented).

These appear in the diagram only where marked, and are not described as working.

## Dependency direction

```text
@rake/connector-filesystem ──▶ @rake/connector-sdk
@rake/connector-sftp ────────▶ @rake/connector-sdk
@rake/connector-postgres ────▶ @rake/connector-sdk
@rake/connector-rest ────────▶ @rake/connector-sdk
@rake/core ──────────────────▶ @rake/connector-sdk
@rake/query ─────────────────▶ @rake/connector-sdk
@rake/query-duckdb ──────────▶ @rake/query + @rake/connector-sdk
@rake/flow ──────────────────▶ @rake/connector-sdk
@rake/execution ─────────────▶ @rake/connector-sdk + zod
@rake/cli ───────────────────▶ @rake/core + official connectors + @rake/query
```

Rules:

- No circular dependencies.
- Connectors depend on the SDK only.
- The runtime never imports a concrete connector package.
- `@rake/query` and `@rake/core` never import DuckDB; only the optional adapter
  does.
- Typed connector helpers accept `OperationInvoker`, so they work with
  `RakeSource` without importing core.

## Request lifecycle

```mermaid
sequenceDiagram
  participant App
  participant Source as RakeSource
  participant Runtime as Rake
  participant Conn as ConnectorInstance

  App->>Source: execute("list", input, options)
  Source->>Runtime: dispatch
  Runtime->>Runtime: assert open
  Runtime->>Runtime: find operation definition
  Runtime->>Runtime: check required capabilities
  Runtime->>Conn: connect() (once, single-flight)
  Runtime->>Runtime: build OperationContext (signal + deadline)
  Runtime->>Conn: execute(operation, input, context)
  Conn-->>Runtime: result or error
  Runtime-->>App: result or RakeError
```

## Failure handling

- Connector creation failure rolls back instances already created.
- Eager connect failure closes every instance created so far.
- Operation failures are normalized to `RakeError` with a stable code.
- Timeouts and caller aborts reject promptly; connectors still receive the
  abort signal and are expected to release resources.
- `close()` is idempotent and closes instances in reverse creation order.
