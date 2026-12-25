# Roadmap

Rake Runtime is an early, pre-1.0 framework. The implemented vertical slices
are listed in [`STATUS.md`](./STATUS.md); this document records the broader
direction and the boundaries of the current release.

## Delivered foundation

- **Toolchain:** TypeScript monorepo with pnpm workspaces, strict compiler
  checks, Biome, Vitest, coverage floors, per-package builds, and
  Apache-2.0 licensing.
- **Connector SDK and runtime:** manifests, capability declarations, typed
  operation contexts, cancellation and deadlines, structured redacted errors,
  explicit connector registration, lifecycle rollback, conformance tests, and
  allow-listed plugin loading.
- **Official connectors:** local filesystem and SFTP storage operations;
  PostgreSQL native database operations with caller-described scan pushdown;
  and policy-bounded REST request/pagination operations.
- **Query:** an engine-agnostic service with bounded private disk staging and an
  optional DuckDB adapter for parameterized SQL over CSV/JSON/JSONL, opt-in
  direct local scans, and caller-described connector scans.
- **Flow and execution:** lazy streaming transforms and sink writing; embedded
  handlers and an isolated child-process execution provider behind one
  request/event/result contract.
- **Developer surface:** CLI, five runnable synthetic-data examples,
  architecture docs, connector authoring guide, packaging verification, and
  integration tests including loopback HTTP/SFTP servers and env-gated live
  PostgreSQL, SFTP, and REST runs.

## Deliberately out of scope for this release

- A database server, replacement storage engine, hosted control plane, or
  mandatory SaaS account system.
- A warehouse, lakehouse, scheduler, workflow orchestrator, or visual builder.
- A universal CRUD abstraction across connectors; each connector exposes its
  native operations and declares only capabilities it actually implements.
- Automatic SQL planning or deriving scan descriptors from SQL. Callers supply
  explicit descriptors and plans report the strategy actually used.
- Distributed federation, cross-database joins/aggregates pushed into sources,
  or Parquet/other file formats.
- Hardened sandboxing of untrusted workers. The isolated execution provider is
  process/failure separation only; stronger isolation requires OS or container
  controls configured by the operator.

## Possible next increments

These are candidates, not commitments or claims of existing support:

- Remote execution with a versioned protocol, TLS, authenticated and authorized
  clients, deadlines, cancellation, heartbeats, backpressure, and auditable
  status.
- Additional connector families (messaging, more databases, storage backends)
  behind the same SDK and conformance requirements.
- More processing operators, format conversions, and stateful/windowed flows,
  if they remain streaming-first and bounded.
- Optional OpenAPI or MCP adapters once their security, policy, and
  conformance criteria are met.
- Automatic query planning with conservative fallback and explicit diagnostics,
  expanding on the caller-described pushdown described in
  [`QUERY-ENGINE.md`](../architecture/QUERY-ENGINE.md).
- Publishing preparation: scope ownership confirmation, public package metadata,
  API documentation, release gating, and a reviewed manual publishing process.
