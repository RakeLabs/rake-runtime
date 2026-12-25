# Connector Specification

Status: **implemented** for `@rake/connector-sdk`, `@rake/core`,
`@rake/connector-filesystem`, `@rake/connector-sftp`,
`@rake/connector-postgres`, and `@rake/connector-rest`.

## Manifest

Every connector declares a manifest. The SDK validates it with
`assertValidManifest`.

```ts
interface ConnectorManifest {
  id: string;          // lowercase kebab-case, e.g. "filesystem"
  name: string;        // human-readable
  version: string;     // semver
  apiVersion: string;  // semver, currently "1.0.0"
  family: "storage" | "database" | "api" | "messaging" | "custom";
  capabilities: CapabilityId[];
  configSchema: JsonSchema;
  operations: OperationDefinition[];
}
```

Validation rules:

- `id` matches `^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$`.
- `version` and `apiVersion` are valid semver.
- `apiVersion` is compatible with the host (`CONNECTOR_API_VERSION`): same major
  and connector minor <= host minor.
- `family` is one of the known families.
- At least one capability and one operation are declared.
- Capabilities and operation names are unique.
- Operation names match `^[a-z][a-zA-Z0-9._-]*$`.
- `configSchema` is an object.

Operations may require a capability that is not declared. That is legal in the
manifest because capability availability can be conditional on configuration.
The runtime enforces it at call time and the conformance kit reports it.

## Capabilities

Capabilities are plain string ids. The framework documents known ids:

```text
storage.{list,read,write,stat,delete}
database.{query,execute,schema,transaction}
api.{request,paginate}
messaging.{publish,subscribe,ack}
dataset.scan
```

A connector may declare custom ids, but must document them. A source must never
advertise a capability it does not implement.

## Operations

```ts
interface OperationDefinition {
  name: string;
  description: string;
  requiredCapabilities: CapabilityId[];
  streaming: boolean;
  inputSchema?: JsonSchema;
  outputSchema?: JsonSchema;
}
```

- `streaming: false` operations are invoked with `execute`.
- `streaming: true` operations are invoked with `stream`, which returns an
  `AsyncIterable`.
- The runtime rejects an operation that is not declared, and rejects a
  non-streaming operation passed to `stream`.

## Lifecycle

```ts
interface ConnectorInstance {
  connect(context): Promise<void>;
  execute(operation, input, context): Promise<unknown>;
  stream?(operation, input, context): AsyncIterable<unknown>;
  healthCheck(context): Promise<HealthStatus>;
  close(): Promise<void>;
}
```

- `connect` is called at most once per instance by the runtime, single-flight.
- `close` must be idempotent and release everything.
- `healthCheck` must not throw for a merely unhealthy source.
- `manifest` is optional on the instance; the runtime uses the factory manifest.

## Configuration

```ts
interface ConfigValidator<TConfig> {
  parse(input: unknown): TConfig;
  toJsonSchema(): JsonSchema;
}
```

- Configuration is validated before `create` is called.
- `create` always receives parsed configuration.
- The runtime-facing `ConnectorFactory` erases the config type at a single
  boundary; `defineConnector<TConfig>` keeps authoring type-safe.

## Contexts

```ts
interface ConnectorContext {
  sourceName: string;
  signal: AbortSignal;
  logger: Logger;
  secrets: SecretAccessor;
  limits: ResourceLimits;
  correlationId: string;
  timeoutMs: number | undefined;
}

interface OperationContext extends ConnectorContext {
  operation: string;
  deadline: number | undefined; // epoch ms
}
```

Connectors must:

- Check `signal` during long operations and streams.
- Respect `limits` (`maxBytes`, `maxRecords`, `maxConcurrency`).
- Never log values returned by `secrets`.

## Errors

All errors thrown by the framework are `RakeError` with a stable code:

```text
RAKE_CONFIG_INVALID          RAKE_MANIFEST_INVALID
RAKE_API_VERSION_MISMATCH    RAKE_CONNECTOR_NOT_FOUND
RAKE_SOURCE_NOT_FOUND        RAKE_SOURCE_ALREADY_EXISTS
RAKE_OPERATION_UNSUPPORTED   RAKE_CAPABILITY_UNSUPPORTED
RAKE_CONNECTION_FAILED       RAKE_OPERATION_FAILED
RAKE_INVALID_INPUT           RAKE_TIMEOUT
RAKE_ABORTED                 RAKE_RUNTIME_CLOSED
RAKE_PATH_ESCAPE             RAKE_SYMLINK_REJECTED
RAKE_LIMIT_EXCEEDED
```

`RakeError.context` is deep-redacted at construction. Unknown errors thrown by a
connector are wrapped with `RAKE_OPERATION_FAILED` and retain the original as
`cause`.

## Conformance kit

`runConnectorConformance(factory, options)` returns a report rather than using a
test runner directly. It checks:

1. The manifest is valid and operation capabilities are declared.
2. A valid configuration is accepted.
3. Each supplied invalid configuration is rejected.
4. An instance can be created.
5. Connect, health check, and close succeed.
6. Close is idempotent.
7. An optional connector-specific exercise passes.

Connector test suites assert `report.passed`.

## Filesystem connector (implemented)

Capabilities: `storage.list`, `storage.stat`, `storage.read`, `storage.write`,
`storage.delete`.

| Operation | Streaming | Input |
| --- | --- | --- |
| `list` | no | `{ path?: string, recursive?: boolean, includeHidden?: boolean }` |
| `stat` | no | `{ path: string }` |
| `read` | yes | `{ path: string, start?: number, end?: number }` |
| `write` | no | `{ path: string, data: string, encoding?: "utf8" \| "base64", overwrite?: boolean, createParents?: boolean, atomic?: boolean }` |
| `delete` | no | `{ path: string, recursive?: boolean, missingOk?: boolean }` |

Configuration:

| Key | Default | Meaning |
| --- | --- | --- |
| `root` | required | Directory the connector is confined to |
| `followSymlinks` | `false` | Resolve symlinks only if the real target stays inside the root |
| `includeHidden` | `false` | Include dot-prefixed entries in `list` |
| `maxReadBytes` | 64 MiB | Maximum bytes per read |
| `maxWriteBytes` | 64 MiB | Maximum bytes per write |
| `maxListEntries` | 10,000 | Maximum entries per list call |

`write` is UTF-8 by default and accepts base64 for binary content. With
`atomic: true` (the default) it writes a restrictive temporary file in the same
directory and renames it into place. `overwrite: false` fails when the
destination exists. Deleting the configured root is refused.

Not implemented and not advertised: random-access seek, SQL, transactions.

## SFTP connector (implemented)

Capabilities: `storage.list`, `storage.stat`, `storage.read`, `storage.write`,
`storage.delete`. Client: `ssh2@1.17.0`.

| Operation | Streaming | Input |
| --- | --- | --- |
| `list` | no | `{ path?: string, recursive?: boolean, includeHidden?: boolean }` |
| `stat` | no | `{ path: string }` |
| `read` | yes | `{ path: string, start?: number, end?: number }` |
| `write` | no | `{ path: string, data: string, encoding?: "utf8" \| "base64", overwrite?: boolean, createParents?: boolean, atomic?: boolean }` |
| `delete` | no | `{ path: string, recursive?: boolean, missingOk?: boolean }` |

Paths are POSIX paths relative to the configured remote root. Absolute paths are
accepted only when they already live inside that root. `read` ranges are
**inclusive** of `end` (SFTP protocol semantics), unlike the filesystem
connector's exclusive `end`.

`write` uses the same UTF-8/base64 contract as the filesystem connector. Atomic
writes create a temporary remote file and rename it into place; replacement uses
`posix-rename@openssh.com` when the server advertises it and falls back to
unlink-then-rename otherwise. `delete` bounds recursive removal with
`maxDeleteEntries`.

Configuration:

| Key | Default | Meaning |
| --- | --- | --- |
| `host` | required | SFTP host name or IP address |
| `port` | `22` | SSH port |
| `username` | required | SSH username |
| `root` | required | Absolute POSIX directory the connector is confined to |
| `password` / `passwordSecret` | — | Password auth; provisioning one form is required unless a key is used |
| `privateKey` / `privateKeySecret` | — | Private-key auth |
| `passphrase` / `passphraseSecret` | — | Private-key passphrase, only with key auth |
| `hostKeys` | — | Trusted OpenSSH public key lines |
| `hostKeyFingerprints` | — | Trusted `SHA256:` fingerprints |
| `knownHostsFile` | — | Local OpenSSH `known_hosts` file read at connect time (1 MiB bound) |
| `knownHosts` | — | Inline OpenSSH `known_hosts` lines, combined with the file |
| `readyTimeoutMs` | `20_000` | SSH handshake timeout |
| `followSymlinks` | `false` | Resolve symlinks only if the real target stays inside the root |
| `includeHidden` | `false` | Include dot-prefixed entries in `list` |
| `maxReadBytes` | 64 MiB | Maximum bytes per read |
| `maxWriteBytes` | 64 MiB | Maximum bytes per write |
| `maxListEntries` | 10,000 | Maximum entries per list call |
| `maxDeleteEntries` | 10,000 | Maximum entries per recursive delete |

A read destroys its stream and waits for its close (bounded to one second) before
returning, so the SFTP handle request is not left pending when a session closes.

Host-key policy:

- At least one `hostKeys`, `hostKeyFingerprints`, `knownHosts`, or
  `knownHostsFile` entry is required. Configuration without trusted key material
  is rejected (`RAKE_CONFIG_INVALID`); there is no option to disable verification.
- The handshake fails closed when the server key does not exactly match a
  configured key blob, a configured SHA256 fingerprint, or a matching
  `known_hosts` entry for the configured host and port.
- `known_hosts` matching supports plain and `*`/`?` wildcard host names, `!`
  negation, hashed host names (`|1|salt|hash`), `@revoked`, and `[host]:port`
  entries. A matching `@revoked` entry rejects the key even if another entry
  trusts it. `@cert-authority` lines and host certificates are not honoured.
- The configured root is canonicalized with `realpath` after connecting and must
  be a directory.

Auth policy:

- Exactly one of password or private-key authentication is required.
- `*Secret` fields are references resolved by the runtime's `SecretAccessor` at
  connect time. Inline values are supported for embedded use but are discouraged;
  neither form is ever logged or placed in error context.

Not implemented and not advertised: `write`, `delete`, `rename`, `mkdir`,
`rmdir`, ssh-agent auth, keyboard-interactive auth, host certificates
(`@cert-authority`), connection pooling, and automatic reconnect.

## PostgreSQL connector (implemented)

Capabilities: `database.query`, `database.execute`, `database.transaction`,
`database.schema`, and `dataset.scan`. Client: `pg@8.23.1` with `pg-cursor@2.22.1`.
The connector can participate in local queries as a scan dataset
when the caller supplies a `QueryDataset.scan` descriptor.

| Operation | Streaming | Input |
| --- | --- | --- |
| `query` | yes | `{ sql: string, params?: PostgresParam[], maxRows?: number }` |
| `scan` | yes | `{ schema?, table, columns?, where?, maxRows? }` |
| `execute` | no | `{ sql: string, params?: PostgresParam[] }` |
| `transaction` | no | `{ statements: { sql, params }[], isolationLevel?, readOnly? }` |
| `schema` | no | `{ schema?: string, table?: string }` |

`execute` returns `{ command, rowCount }`; `transaction` returns
`{ statements: ExecuteResult[] }`; `schema` returns
`{ schema, tables: { schema, name, kind, columns }[] }`, where each column has
`name`, `dataType`, `nullable`, `ordinalPosition`, and an optional `default`.
`kind` is one of `table`, `partitioned table`, `view`, `materialized view`, or
`foreign table`. `query` streams one row object per column name. Parameters are
always bound, never interpolated. Accepted parameter types: `null`, boolean,
finite number, bigint, string, `Date`, and `Uint8Array`.

`scan` is the normalized `dataset.scan` operation. It never accepts SQL
text. The connector first reads the relation's current columns from `pg_catalog`
with bound parameters, rejects unknown relations or columns with
`RAKE_INVALID_INPUT`, then builds one quoted `SELECT` over the validated
projection (`*` expanded to the discovered columns) with an optional `AND`
conjunction of `=`, `<>`, `<`, `<=`, `>`, or `>=` comparisons. Predicate values
are bound; they are never interpolated. Each predicate value is a string (at most
10,000 characters), finite number, or boolean; nulls, `OR`, `IN`, `LIKE`,
functions, and subqueries are rejected. Limits: at most 256 projected columns,
32 predicates, and the smaller of the connector `maxRows`, per-call `maxRows`,
and the operation context record limit. Generated SQL is logged only at debug
level without literal values or credentials.

Configuration:

| Key | Default | Meaning |
| --- | --- | --- |
| `host` | required | PostgreSQL host name or IP address |
| `port` | `5432` | TCP port |
| `database` | required | Database name |
| `user` | required | Role name |
| `password` / `passwordSecret` | — | At most one; the secret reference is resolved at connect time |
| `ssl` | `false` | Use TLS |
| `sslRejectUnauthorized` | `true` | Verify the server certificate; insecure if disabled |
| `maxConnections` | `4` | Pool size (maximum 50) |
| `connectionTimeoutMs` | `10_000` | Wait for a pooled connection |
| `idleTimeoutMs` | `30_000` | Idle connection lifetime |
| `statementTimeoutMs` | `30_000` | Server `statement_timeout` and client query timeout |
| `batchSize` | `256` | Rows fetched per cursor read |
| `maxRows` | `100_000` | Streamed row cap; a per-call `maxRows` may only lower it |
| `maxExecuteRows` | `10_000` | Post-fetch row bound for `execute` |
| `applicationName` | `rake-runtime` | `application_name` on pooled connections |

Safety rules:

- SQL text is trusted application input; values are bound. The connector is not a
  SQL sandbox and does not parse or rewrite statements.
- A cursor is closed and the client destroyed on abort or error. A checked-out
  client keeps an `error` listener so a server-side disconnect fails the
  operation with `RAKE_OPERATION_FAILED` and destroys the client instead of
  hanging or emitting an unhandled error; the pool replaces it.
- Transactions run in one `BEGIN`/`COMMIT`; a failure triggers `ROLLBACK` and
  destroys the client. `transaction` accepts at most 100 statements.
- Errors expose SQLSTATE and the operation, not driver messages. Passwords and
  resolved secrets are never logged.
- `schema` reads `pg_catalog` with bound parameters only. It caps a call at
  1,000 relations and 10,000 columns, rejects malformed catalog rows, and does
  not infer nullability or defaults beyond what PostgreSQL reports.
- `scan` validates identifiers against the relation's current columns, quotes
  every identifier, and binds every literal. It performs only a simple
  projection plus an `AND` conjunction; joins, aggregates, and `OR` stay local.

Not implemented and not advertised: automatic SQL parsing/derivation of scan
descriptors, join or aggregate pushdown, distributed cross-source SQL, `COPY`,
prepared-statement caching, LISTEN/NOTIFY, pool-level retry, and server-side
cursors outside a single operation.

## REST connector (implemented)

Capabilities: `api.request`, `api.paginate`. HTTP uses the Node global `fetch`
with manual redirect handling.

| Operation | Streaming | Input |
| --- | --- | --- |
| `request` | no | `{ path, method?, query?, body? }` |
| `paginate` | yes | `{ path, query? }` |

`request` returns `{ status, statusText, url, headers, contentType, format, body,
bytes }`, where `format` is `json` or `text` and an empty body is `null`.
`paginate` yields records from JSON pages.

Configuration:

| Key | Default | Meaning |
| --- | --- | --- |
| `baseUrl` | required | Absolute `http(s)` URL; requests are confined to its origin and path prefix |
| `allowInsecureHttp` | `false` | Permit plain HTTP; loopback is not exempt |
| `allowedPathPrefixes` | `[]` | Optional path prefixes under `baseUrl`; empty allows the whole base path |
| `allowedMethods` | `["GET", "HEAD"]` | Methods the connector may issue; mutating methods must be opted into |
| `timeoutMs` | `15_000` | Total request timeout, including redirects and body download |
| `maxResponseBytes` | 5 MiB | Maximum bytes read from one response |
| `maxRequestBodyBytes` | 1 MiB | Maximum serialized JSON body |
| `redirectMode` | `error` | `error`, `manual`, or same-origin `follow` |
| `maxRedirects` | `3` | Redirect hops allowed in `follow` mode |
| `failOnHttpError` | `true` | Throw `RAKE_OPERATION_FAILED` for non-2xx instead of returning the response |
| `userAgent` | `rake-runtime/0.0.0` | `User-Agent` header |
| `auth` | `{ type: "none" }` | `bearer`, `basic`, or custom `header` using secret references |
| `pagination` | `{ mode: "none", ... }` | `link` or `json` pagination with page/record/byte bounds |

Input rules:

- `path` is relative to `baseUrl`. Absolute URLs, protocol-relative paths,
  backslashes, query strings, fragments, dot segments, and encoded separators are
  rejected. Use the `query` object for parameters; repeated values are supported.
- A body is allowed only for `POST`, `PUT`, `PATCH`, and `DELETE`, and must be
  JSON-serializable within `maxRequestBodyBytes`.
- Headers are not caller-controlled. Auth and transport headers come from
  configuration.
- Redirect targets and pagination URLs pass the same origin and prefix checks;
  cross-origin targets fail with `RAKE_PATH_ESCAPE`.
- `mode: "link"` reads an RFC 5988 `Link` header with `rel="next"`.
  `mode: "json"` reads a dot-separated `nextPath` and an optional dot-separated
  `recordsPath` from each JSON page.
- `paginate` requires `GET`, requires JSON responses, and is bounded by
  `maxPages`, `maxRecords` (and the operation context's `maxRecords`), and
  `maxTotalBytes`.
- A health check probes the base URL with `HEAD`, or `GET` when only `GET` is
  allowed, under the same timeout and signal.

Not implemented and not advertised: OpenAPI discovery, arbitrary header input,
GraphQL, retries, streaming `request` bodies or responses, OAuth flows,
client-certificate auth, and proxy configuration.

## Connector families

| Family | Connectors today | Native operations |
| --- | --- | --- |
| `storage` | filesystem, sftp | `list`, `stat`, streamed `read`, `write`, `delete` |
| `database` | postgres | streamed `query`, `execute`, `transaction` |
| `api` | rest | `request`, streamed `paginate` |

No connector is required to implement CRUD, and no shared operation set spans
families. Callers discover capabilities and operations from the manifest before
invoking them.
