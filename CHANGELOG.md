# Changelog

All notable changes are recorded here. Rake Runtime is pre-1.0; see
[`docs/API-STABILITY.md`](./docs/API-STABILITY.md) for the compatibility policy.

## 0.1.0 - 2026-12-30

First public release. All eleven packages are published on npm under unscoped
`rake-*` names at version `0.1.0`; the core runtime package is `rake-runtime`.

### Security

- DuckDB filesystem access is now confined to explicit `allowedDirectories`
  (the OS temporary directory by default) after startup, and
  `enable_external_access` is disabled for the instance lifetime. `read_*` and
  `glob` table functions can no longer read arbitrary files.
- The CLI stages and spills queries inside one private per-run directory and
  passes it as the DuckDB allow-list.
- SFTP reads that end before the requested range now fail with
  `RAKE_OPERATION_FAILED` instead of returning truncated data.
- CI adds a high-severity dependency audit, CodeQL analysis, and Dependabot.

### Added

- CLI query deadlines: `rake query --timeout-ms <n>` (`1`..`86400000` ms) bounds
  plugin/config/runtime setup, staging, execution, and row streaming. Expiry
  cancels cooperatively through `rake-query`'s `AbortSignal`, removes the
  private staging directory and temporary files, keeps stdout JSON
  Lines-only, and reports `RAKE_TIMEOUT` with exit code `1` (external cancel
  remains `RAKE_ABORTED`/`130`). Unit and built-CLI subprocess tests cover usage
  validation, slow query and staging aborts, deadlines elapsing during setup,
  and temp cleanup.
- Safe query failure details: engine and parse failures now include a
  single-line, at-most-300-character `context.detail` (available through
  `safeErrorDetail` and printed by the CLI error payload) for bad CSV/JSON
  registration, malformed SQL, blocked DuckDB file access, and runtime engine
  failures. Outer error codes and messages are unchanged. Details redact URL
  credentials, bearer/credential assignments, and path-like tokens (`<path>`),
  and drop stack frames, engine line snippets, and cause chains; secrets and
  paths outside allowed roots are not exposed.
- CLI file dataset descriptors: `rake query --file-dataset
  <table=source:descriptor-file>` (repeatable and mixable with `--dataset`)
  reads a bounded JSON descriptor that may set `path`, `format`, `csv`, `json`,
  `maxBytes`, and an absolute `directPath`. CSV/JSON parse options are now
  exposed through the CLI, strict option validation rejects unknown properties,
  wrong option types, and options for the wrong format before staging or engine
  work, and `maxBytes` can only lower the service per-dataset byte limit (both
  staged and direct scans clamp higher values). A descriptor with `directPath`
  follows the same `--direct-root` pairing and containment rules as
  `--direct-dataset`. Unit and built-CLI subprocess tests cover headerless CSV
  and JSON array options, direct descriptors, byte limits, duplicate tables,
  and invalid descriptors.
- CLI direct local scan datasets: `rake query` now accepts repeatable
  `--direct-dataset <table=source:absolute-file[:format]>` paired with
  repeatable `--direct-root <absolute-dir>`. Both layers receive the same root
  policy: the query service enforces absolute paths, `realpath` containment,
  regular-file and byte-limit checks, while the DuckDB adapter allows only the
  private staging directory plus those roots. Staging remains the default;
  direct datasets without a root, relative paths, and unused roots are rejected.
  Scan-only or direct-only plans report their own strategy, mixed direct,
  staged, and scanned queries report `staged-scan` overall with per-dataset
  library metadata, and `--explain` works for direct datasets. Unit and
  built-CLI subprocess tests cover direct queries, mixed joins, explain, and
  containment failures.
- CLI scan datasets: `rake query --scan-dataset <table=source:descriptor-file>`
  (repeatable and mixable with `--dataset`) reads a bounded JSON scan descriptor
  and passes it unchanged to `rake-query`, which validates it strictly before any
  connector call. The source must provide the `scan` operation (`dataset.scan`);
  scan-only plans report `pushdown`, mixed plans stage files and scan rows
  locally, and there is no SQL parsing, planner, or fallback to `read`. CLI unit
  and built-CLI subprocess tests cover explicit descriptors, mixed joins,
  `--explain`, malformed files/specs, invalid descriptor shapes, duplicate table
  names, and non-scan sources.
- Explicit connector plugin loading (`loadConnectorPlugins` in `rake-runtime` and
  repeatable `--plugin <module>` in the CLI). A module is imported only when it
  is both requested and listed in the operator-supplied allow-list; there is no
  discovery from configuration, directories, or manifests. Each plugin must
  export a manifest-valid connector factory as `connector` (configurable export
  name in the library API), duplicate modules and ids are rejected, and plugins
  may not replace built-in CLI connector ids. Importing executes
  module code with host privileges; this is not a sandbox.
- Opt-in direct local scans for queries (`QueryDataset.directPath` with
  `QueryServiceOptions.directScan.allowedDirectories`). The query service
  resolves both paths through `realpath`, requires a regular file strictly inside
  an allowed directory, enforces the per-dataset byte limit, and registers the
  file in DuckDB without staging. Plans report `direct-scan` with `directBytes`,
  and mixed direct/staged queries report each dataset's strategy plus a note.
  Strictly a local optimization.
- PostgreSQL `dataset.scan` and caller-described query pushdown. The connector
  advertises `dataset.scan` and streams a normalized
  single-relation descriptor (`schema`, `table`, `columns`, `where`, `maxRows`)
  with no SQL input: identifiers are validated against `pg_catalog`, quoted, and
  predicate values/`LIMIT` are bound. Up to 256 projected columns and 32 `AND`
  predicates (`=`, `<>`, `<`, `<=`, `>`, `>=`) are accepted; `OR`, nulls, `IN`,
  `LIKE`, functions, and subqueries are rejected with `RAKE_INVALID_INPUT`.
  `rake-query` accepts a strict `QueryDataset.scan` descriptor, streams the
  connector's rows to a private JSON Lines staging file (bigint/date/binary
  serialized), applies the same byte/record/abort/cleanup limits, and reports
  per-dataset `pushdown` metadata plus mixed-strategy and pushdown notes. One
  local SQL query can now join a pushed-down PostgreSQL table with a staged
  local CSV and still runs all joins/aggregates in DuckDB. Rake does not parse
  SQL to derive descriptors and does not retry a failed scan with another
  strategy.
- A runnable `examples/postgres-scan-query` example and Getting Started section
  showing a caller-described PostgreSQL scan joined with a local CSV, with an
  offline CSV fallback and a live `RAKE_POSTGRES_*` path that exercises the
  integration suite's real pushdown plan.
- Storage writes and deletes for the filesystem and SFTP connectors. Both now
  advertise `storage.write` and `storage.delete`, completing the
  `read → transform → write` loop. `write` accepts `{ path, data, encoding,
  overwrite, createParents, atomic }` with a JSON-safe string payload (UTF-8 or
  base64), returns `{ path, bytesWritten, created, overwritten }`, and is atomic
  by default: filesystem stages a temporary file plus `rename`, SFTP prefers
  `posix-rename@openssh.com` with an unlink-then-rename fallback. `delete`
  supports `recursive` and `missingOk`, bounds recursive removal with
  `maxDeleteEntries`, and both connectors refuse to write to or delete the
  configured root. New `maxWriteBytes` (64 MiB) bounds payloads.
- V8 coverage with enforced global floors and a `pnpm test:coverage` script.
- A live PostgreSQL fault-injection test that terminates a streaming backend
  and verifies typed failure plus pool recovery, plus live abort and early-exit
  pool-recovery tests.
- Loopback SFTP coverage for a destroyed socket mid-transfer and a unit test for
  truncated reads, plus real-handshake write/replace/rename/delete exercises
  (including the `posix-rename` fallback) against the in-memory server.
- Live SFTP coverage for `stat` and a bounded `read`, not just listing.
- An opt-in (`RAKE_REST_LIVE=1`) public-API suite covering GitHub, JSONPlaceholder,
  Hacker News, Open-Meteo, `raw.githubusercontent.com`, and httpbin: JSON/text
  decoding, HEAD, numeric query parameters, Link-header pagination, auth and
  user-agent delivery, redirects, 404/timeout mapping, abort, origin
  confinement, and health. Base URLs can be overridden with `RAKE_REST_*_BASE`.
- File-query edge-case coverage through the real filesystem connector, staging
  layer, and DuckDB adapter: UTF-8 BOM, CRLF, quoted commas and newlines, empty
  and header-only files, ragged rows, a 1 MiB field, blank/invalid JSONL,
  unicode paths, staged-byte limits, and DuckDB confinement.
- Resource-reuse coverage: 50 aborted queries and 25 early consumer exits on one
  query service, then 50 aborted reads on one loopback SFTP connection, with a
  correct final operation and no session growth.
- End-to-end coverage of the shipped developer surface: the built CLI is spawned
  for 20 cases (discovery, config, sources, execute/stream, write/delete, REST,
  deadlines, SQL/JSONL joins, direct and scan datasets, file descriptors,
  plugins, usage errors, oversized input, traversal, secret redaction, missing
  secrets); all five documented examples run as child processes with output
  assertions (the PostgreSQL one offline and, when configured, live); and a
  plain-Node consumer imports all eleven `dist/` entrypoints and composes them.
- Static packaging invariants for every workspace package: name, version,
  repository metadata, license, ESM entrypoint, packed-file allow-list, CLI bin
  shebang, and internal `workspace:*` dependencies.
- Deterministic pull/backpressure tests: `map` and `batch` read upstream only as
  fast as the consumer pulls.
- `docs/API-STABILITY.md` and this changelog.
- Federation and pushdown are explicitly scoped: opt-in `dataset.scan`, a
  normalized predicate/projection contract, conservative planner limits, and
  direct local scans as the first slice. Nothing is advertised until its
  acceptance evidence exists.

### Fixed

- PostgreSQL cursor queries no longer leave a `statementTimeoutMs` timer alive
  after completion. Passing `query_timeout` at the pool level made `pg` arm a
  timer that only an ordinary query callback clears, and `pg-cursor` never calls
  that callback; a completed scan kept Node processes alive for the full timeout
  (30 seconds by default). Pool-level `query_timeout` is removed, ordinary
  queries pass it per call, and cursor reads race and clear their own timer in
  `finally`. Found by the new live PostgreSQL example subprocess test, which
  timed out at 30 seconds before the fix; a live stalled-query test now also
  verifies `RAKE_TIMEOUT` and pool recovery.
- PostgreSQL streaming no longer hangs or emits an unhandled `error` when the
  server drops the connection. The transport keeps an error listener for the
  whole checkout, races cursor reads and close against the disconnect, and
  destroys the broken client, so the query fails with `RAKE_OPERATION_FAILED`
  and the pool recovers. Found by the live termination test.
- SFTP reads now wait (bounded by one second) for the stream to close before
  completing. Closing the SSH session immediately after a read could otherwise
  make ssh2 throw `No response from server` from its channel-close handler.
- DuckDB CSV scans no longer silently drop ragged rows. `read_csv_auto` now uses
  `null_padding = true`, so short rows are padded with `NULL` and surplus
  columns are kept as `columnN`. The scan is serialized (`parallel = false`)
  because DuckDB rejects padding together with quoted newlines; multi-line CSV
  fields still parse correctly.
- Connection failures now include the stable `causeCode` when the connector
  raised a `RakeError`, so a missing secret or invalid credential is
  distinguishable from an unreachable server. The cause message and secret
  values are still never exposed.

### Changed

- Workspace packages are published to npm as unscoped `rake-*` packages at
  version `0.1.0`, with `repository`, `homepage`, and `bugs` metadata; package
  imports and documentation use the new names.
- README redesigned with a hero banner, layered architecture diagram, and query
  strategy diagram in `docs/assets/`.
- Repository enforces LF line endings through `.gitattributes`; the Windows
  direct-scan test normalizes its expected path through `realpath`.
- Root `package.json` declares the Apache-2.0 license.
- Query documentation records the DuckDB filesystem confinement boundary.
- Packing and installing all eleven packages into a fresh consumer project
  through local `file:` overrides was verified before the 0.1.0 publication;
  both the library and CLI ran successfully.
- Onboarding documentation fixes from the fresh-developer QA pass: the CLI query
  example binds its positional placeholder, Getting Started no longer claims the
  CLI lacks storage writes, and `examples/file-query` has a README covering its
  optional SFTP source. `docs/guides/PUBLISHING.md` notes the pnpm 12
  `allowBuilds`/override requirements for local packed-consumer verification.

## 0.0.0

- Initial implementation and hardening:
  connector SDK, core runtime, filesystem, SFTP, PostgreSQL, REST, query,
  DuckDB adapter, flow, execution, CLI, examples, docs, and tests.
