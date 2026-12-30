# API stability and versioning

Status: **0.1.0 — pre-1.0. Expect breaking changes.** Public packages are
published on npm as `rake-*`; the monorepo remains the source of truth.

## Versioning

- The monorepo and every workspace package stay on the same version.
- Until `1.0.0`, versions use `0.x.y` and follow this rule:
  - `0.x.0` may contain breaking changes.
  - `0.x.y` contains compatible fixes and additive changes.
- There is no long-term support branch before `1.0.0`. Upgrade by reading the
  changelog and running `pnpm check` against your integration.
- A `1.0.0` release requires a documented deprecation window for any renamed or
  removed public API, plus passing live PostgreSQL, SFTP, and OS-matrix CI.

## Stability tiers

| Tier | Surface | Promise before 1.0 |
| --- | --- | --- |
| Stable | `rake-connector-sdk` public types, connector manifest shape, capability names, `RAKE_*` error codes | Additive changes only; breaking changes need a `0.x.0` release and a migration note |
| Stable | CLI commands, flags, exit codes, and JSON error shape | Additive changes preferred; removals announced in the changelog |
| Stable | Connector operation names and their documented input/output shapes | Additive optional fields only |
| Provisional | `rake-runtime` runtime API, `rake-query` service API, `rake-flow`, `rake-execution` | Usable, tested, but names and options may change in a `0.x.0` |
| Provisional | `rake-query-duckdb` adapter options and `allowedDirectories` defaults | Tied to the DuckDB driver; may change in a `0.x.0` |
| Internal | Anything not exported from a package `index.ts`, `src/internal/*`, test helpers, staging file names, plan `strategy` strings | No compatibility promise |

Capability names (`list`, `read`, `stat`, `query`, `execute`, `scan`, `request`,
`paginate`, `publish`, `subscribe`, `transaction`, `schema`, `healthCheck`) and
error codes are part of the connector contract. Adding a capability or error
code is additive. Renaming or removing one is breaking.

## Connector compatibility

Connectors declare `apiVersion` in their manifest. The SDK rejects a connector
whose major API version does not match. Within a major version, new optional
capabilities and manifest fields may appear; connectors must ignore unknown
optional fields rather than assume a closed schema.

The conformance kit is the compatibility test. A connector is not considered
compatible just because it type-checks; it must pass
`runConnectorConformance` for every capability it advertises.

## Deprecation

- Mark deprecated APIs with `@deprecated` in JSDoc and keep them working for at
  least one `0.x.0` release.
- Document the replacement in the changelog and the relevant architecture doc.
- Remove deprecated APIs only in a `0.x.0` release with a migration note.

## What is not promised

- Exact query plans, DuckDB type inference, or error message text.
- Staged file names, temporary directory layout, or process protocol frames.
- Performance characteristics. There are no benchmarks yet.
- Compatibility with unlisted Node.js versions. The supported floor is Node 22.
- Windows ACL semantics for POSIX permission bits.

## Reporting an incompatibility

Open an issue with the package version, Node version, platform, the smallest
reproduction, and the expected versus actual behaviour. Do not include secrets
or real customer data.
