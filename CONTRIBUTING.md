# Contributing to Rake Runtime

Thanks for helping build Rake. This project is early; the contract is still
moving, but the quality bar is not.

## Requirements

- Node.js 22 or newer (Node 24 is the primary target).
- pnpm 12 (`corepack enable` is the simplest way to get it).
- Git.

## Setup

```bash
pnpm install
pnpm build
```

## Checks

Every change must pass the full gate before it is considered done:

```bash
pnpm format:check   # Biome formatting
pnpm lint           # Biome linting
pnpm typecheck      # tsc --noEmit per package and for integration tests
pnpm test           # unit tests
pnpm build          # emitted JS + declarations
pnpm test:integration
pnpm test:coverage  # unit tests with enforced coverage floors
pnpm audit --audit-level high
```

`pnpm check` runs format, lint, typecheck, unit tests and build in sequence. CI
additionally runs coverage, the dependency audit, and CodeQL.

Live PostgreSQL and SFTP tests are skipped unless their environment variables are
set. The loopback SFTP test runs by default. Build before integration tests so the
built CLI is available for the POSIX SIGINT test. CI runs the PostgreSQL path
against a service container. To run either live path locally, provide the
variables listed in
[`docs/implementation/STATUS.md`](./docs/implementation/STATUS.md) (integration
tests section); host-key verification is never disabled for SFTP.

Do not disable a test, weaken an assertion, add `@ts-ignore`, or cast values to
`any` to get a green run. Fix the cause. If an exception is genuinely required,
explain it in the pull request and record it.

## Repository layout

```text
packages/
  connector-sdk/          Connector contract and conformance kit
  core/                   Embedded runtime
  connector-filesystem/   Official filesystem connector
  connector-sftp/         Official SFTP connector
  connector-postgres/     Official PostgreSQL connector
  connector-rest/         Official REST connector
  query/                  Engine-agnostic query service and bounded staging
  query-duckdb/           Optional DuckDB query engine adapter
  flow/                   Lazy, bounded AsyncIterable transforms
  execution/              Embedded and isolated execution providers
  cli/                    Allow-listed command-line front end
examples/                 Runnable examples with synthetic data
tests/integration/        Cross-package end-to-end tests
docs/                     Architecture, guides, implementation status
```

Dependency direction is strict:

```text
connector-filesystem ──▶ connector-sdk + zod
connector-sftp ────────▶ connector-sdk + ssh2 + zod
connector-postgres ────▶ connector-sdk + pg + pg-cursor + zod
connector-rest ────────▶ connector-sdk + zod
core ──────────────────▶ connector-sdk
query ─────────────────▶ connector-sdk + zod
query-duckdb ──────────▶ query + connector-sdk + @duckdb/node-api
flow ──────────────────▶ connector-sdk
execution ─────────────▶ connector-sdk + zod
cli ───────────────────▶ core + official connectors + connector-sdk
                         + query + query-duckdb + zod
```

Connectors never import from `rake-runtime`. Typed operation helpers accept the
`OperationInvoker` interface from the SDK instead. `query` and `core` never
import DuckDB; only the optional adapter does. Flow and execution do not depend
on a concrete connector or on `rake-runtime`.

## Adding a connector

1. Create `packages/connector-<name>` with `rake-connector-sdk` as a dependency.
2. Define a configuration validator and an operation list.
3. Implement `ConnectorInstance` (`connect`, `execute`, optional `stream`,
   `healthCheck`, `close`).
4. Wrap it with `defineConnector` and export the factory.
5. Add conformance tests with `runConnectorConformance`.
6. Add behaviour tests for the operations, including failure and cancellation.
7. Document the connector's capabilities and limitations.

See [`docs/guides/BUILD-A-CONNECTOR.md`](./docs/guides/BUILD-A-CONNECTOR.md).

## Commit and publishing policy

- Do not commit, push, or publish packages without explicit approval.
- Do not commit credentials, tokens, private keys, or real customer data.
- Examples and tests must use synthetic data only.

## Style

- Strict TypeScript. `unknown` at boundaries, validated before use.
- ESM with explicit `.js` extensions on relative imports.
- Public APIs need types, and JSDoc where behaviour is not obvious.
- Keep core dependencies small. Optional drivers belong in optional packages.

## Security

See [`SECURITY.md`](./SECURITY.md). Do not open a public issue containing
secrets or exploit details.
