# Implementation Status

Last verified: 2026-12-25

This document summarizes what is implemented, what has actually been verified,
and the known limits of the current pre-1.0 codebase. The code and test suite are
the source of truth; every claim below has a command or test behind it.

## Current capabilities

- **Monorepo and toolchain:** pnpm workspaces, strict TypeScript, Biome
  formatting/linting, Vitest unit and coverage runs, per-package builds,
  integration test typechecking, and Apache-2.0 licensing.
- **Connector SDK (`@rake/connector-sdk`):** manifests and API version checks,
  capability declarations, operation definitions, typed contexts, cancellation
  and deadlines, stable `RakeError` codes, conservative redaction, and a
  connector conformance kit.
- **Runtime (`@rake/core`):** explicit connector registration, named sources,
  lazy or eager connect, capability-gated dispatch, cancellation propagation,
  partial-initialization rollback, idempotent close, and explicit allow-listed
  plugin loading.
- **Filesystem (`@rake/connector-filesystem`):** root-confined `list`, `stat`,
  streamed `read`, `write`, and `delete`; traversal defense; fail-closed symlink
  policy; byte/entry limits; and atomic replace.
- **SFTP (`@rake/connector-sftp`):** `list`, `stat`, streamed `read`, `write`,
  and `delete` over `ssh2`; mandatory host-key verification using pinned keys,
  SHA256 fingerprints, or bounded `known_hosts` files/lines; secret-reference or
  inline credentials; remote-root confinement; symlink policy; byte/entry
  limits; and atomic replace.
- **PostgreSQL (`@rake/connector-postgres`):** pooled connections; streamed
  parameterized `query`; validated `scan` projection/predicate pushdown;
  bounded `execute`, `transaction`, and `schema` operations; server/client
  timeouts; row limits; cancellation/recovery; and secret-backed passwords.
- **REST (`@rake/connector-rest`):** policy-bounded `request` and streamed
  `paginate`; base-URL/path-prefix confinement; opt-in plain HTTP, mutating
  methods, and same-origin redirects; secret-reference auth; bounded
  request/response bodies and pagination; and redaction.
- **Query (`@rake/query`):** engine-agnostic query service with streaming
  bounded disk staging, parameter binding, per-dataset and total limits,
  cancellation/abort handling, guaranteed staging cleanup, plan metadata, and
  opt-in direct local scans confined by `realpath` and an operator allow-list.
  Caller-described `scan` descriptors invoke a connector's `dataset.scan`
  operation and stage the output as JSON Lines.
- **DuckDB adapter (`@rake/query-duckdb`):** optional adapter accepting one
  read-only `SELECT`; staged CSV/JSON/JSONL views; bounded results and memory;
  cancellation/interrupt; idempotent close; and DuckDB filesystem access locked
  to explicit allowed directories.
- **Flow (`@rake/flow`):** lazy, pull-based `map`, `filter`, `flatMap`,
  `validate`, `batch`, pipeline composition, and `writeToSink` with cleanup and
  bounded concurrency/batch sizes.
- **Execution (`@rake/execution`):** shared request/event/result contract;
  embedded explicit-handler execution; and an isolated one-child-per-execution
  NDJSON provider with strict protocol validation, deadlines, cancellation, and
  guaranteed termination.
- **CLI (`@rake/cli`):** allow-listed connector discovery/inspection, strict
  config validation, source list/health, single-operation run/stream, and SQL
  queries over staged files, connector scans, and opt-in direct local scans.
  Output is JSON or JSON Lines. `rake query --timeout-ms` bounds setup, staging,
  and execution and reports `RAKE_TIMEOUT` separately from `RAKE_ABORTED`.
- **Examples:** five runnable examples with synthetic data covering filesystem
  listing, file queries, PostgreSQL scan queries with an offline fallback,
  flow/execution, and the CLI.

## Latest verification evidence

Run on Windows with Node.js 24.18.0 and pnpm 12.11.2 after the final cleanup
pass:

```text
pnpm format:check     passed (176 files checked)
pnpm lint             passed (176 files checked)
pnpm typecheck        passed (all packages and integration tests)
pnpm test             41 files passed, 504 tests passed
pnpm build            passed (all 11 workspace packages)
pnpm test:coverage    passed; statements 81.03%, branches 77.04%,
                      functions 78.77%, lines 81.4%
pnpm test:integration 12 files passed, 4 skipped; 70 tests passed, 28 skipped
pnpm audit --audit-level high  no known vulnerabilities found
```

The coverage floors enforced by `vitest.config.ts` are 78% statements, 73%
branches, 76% functions, and 78% lines over `packages/*/src` (index re-exports
excluded).

With all live suites enabled on 2026-12-25 (local PostgreSQL 16,
OpenSSH SFTP, and public REST APIs via `RAKE_REST_LIVE=1`) and built package
output, the integration run passed 15 files / 97 tests with 1 file and 1 test
skipped. The remaining skip is the POSIX-only SIGINT subprocess test on
Windows. The REST live suite depends on public internet availability and
third-party rate limits even though every test passed in this run; the
deterministic loopback REST integration suite always runs without external
network access.

`pnpm audit --audit-level high` reported no known vulnerabilities at the time of
the latest audit. Packing and installing all workspace packages into a clean
local consumer was verified manually; nothing has been published.

## Integration test configuration

Live suites are skipped when their environment variables are absent.

- **PostgreSQL:** `RAKE_POSTGRES_HOST`, `RAKE_POSTGRES_DATABASE`,
  `RAKE_POSTGRES_USER`, and optionally `RAKE_POSTGRES_PORT`,
  `RAKE_POSTGRES_PASSWORD`, and `RAKE_POSTGRES_SSL`.
- **SFTP:** `RAKE_SFTP_TEST_HOST`, `RAKE_SFTP_TEST_USER`,
  `RAKE_SFTP_TEST_HOST_KEY`, and either `RAKE_SFTP_TEST_PASSWORD` or
  `RAKE_SFTP_TEST_PRIVATE_KEY`; optionally `RAKE_SFTP_TEST_PORT` and
  `RAKE_SFTP_TEST_ROOT`.
- **Public REST APIs:** `RAKE_REST_LIVE=1`, with optional
  `RAKE_REST_GITHUB_TOKEN` and per-service `RAKE_REST_*_BASE` overrides.

The checks in `pnpm check` are the minimum gate for any change. CI also runs
coverage, the dependency audit, and a live PostgreSQL service job. The CI,
CodeQL, and Dependabot files are configured and were triggered by the initial
push, but their first runs have not been reviewed yet; check the repository
Actions tab for current results.

## Known limitations and open risks

- All workspace packages are `private: true`, version `0.0.0`, and unpublished.
  The `@rake` npm scope ownership has not been verified; registry 404 responses
  do not establish availability.
- The project is pre-1.0. Public APIs may change as documented in
  [`../API-STABILITY.md`](../API-STABILITY.md).
- CI, CodeQL, and Dependabot were triggered by the initial push and have not
  been reviewed to completion yet. Review the first run's OS matrix, live
  PostgreSQL job, coverage, and security scans.
- Remote execution is design-only; no remote worker, authentication,
  authorization, TLS transport, heartbeat, or scheduler exists.
  `@rake/execution` isolated workers provide process/failure separation, **not**
  a hardened security sandbox: they inherit the parent environment, filesystem,
  and network.
- Query support covers staged CSV, JSON, and JSONL, opt-in direct local scans,
  and caller-described connector `scan` output. There is no Parquet, automatic
  SQL planning or descriptor derivation, join/aggregate pushdown, or distributed
  federation. Joins and aggregates execute locally in DuckDB.
- Only PostgreSQL advertises `dataset.scan` today. A caller-described scan is
  not retried through a different strategy if it fails.
- SFTP supports password and private-key authentication only. There is no
  ssh-agent integration, keyboard-interactive auth, host-certificate
  (`@cert-authority`) support, connection pooling, automatic reconnect, or
  streaming write. Host-key verification cannot be disabled.
- PostgreSQL `execute` buffers the driver result; `maxExecuteRows` is a
  post-fetch bound, not a memory bound. Use streamed `query` for large reads.
  SQL text is trusted application input, and `scan` accepts only one relation
  with simple `AND` predicates over a bounded projection.
- REST is a policy boundary, not a network sandbox. An operator who configures a
  broad base URL exposes that origin to application code. There is no OpenAPI
  discovery, GraphQL, OAuth flow, retry, caller-supplied headers, or streaming
  request/response body support.
- Flow cancellation is cooperative; callbacks that ignore `AbortSignal` can
  delay cancellation. There are no stateful windows, joins, retries, or
  orchestration features.
- Query results stream lazily, but sorting/aggregation memory is governed by
  DuckDB's `memory_limit`; no query timeout is built into the library service
  (callers use `AbortSignal`; the CLI owns `--timeout-ms`).
- The DuckDB adapter ships prebuilt native binaries for Windows, macOS, and
  Linux on x64/arm64; other platforms and architectures are not supported.
- The CLI is a one-shot front end: no server/daemon mode, plugin discovery, or
  isolated-execution command. Storage writes use `rake run --operation write`.
- No OpenAPI or MCP adapter is implemented. There is no per-operation
  input/output validation at the runtime boundary; connectors validate their
  own inputs against the schemas published in their manifests.
