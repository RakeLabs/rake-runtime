# Security Policy

## Supported versions

Rake Runtime is pre-1.0. The latest `0.1.x` release line and the current `main`
branch receive security fixes.

## Reporting a vulnerability

Please **do not** open a public issue for a security vulnerability.

Use GitHub's private vulnerability reporting for this repository
("Security" → "Report a vulnerability"). If that is unavailable, open a minimal
public issue that says you have a security report and asks for a private channel.
Do not include exploit details, credentials, or sensitive data in that issue.

There is no dedicated security email address yet; none is invented here on
purpose.

## What to include

- Affected package and version or commit.
- A minimal reproduction using synthetic data.
- Impact: what an attacker can do, and under what deployment assumptions.
- Any suggested fix or mitigation.

## Security expectations for this project

- Credentials, tokens, private keys, and connection strings are never logged.
- Errors and log fields are redacted before emission.
- Filesystem access is confined to a configured root; traversal is rejected.
- Symlinks fail closed unless explicitly enabled, and then only within the root.
- File reads and query staging are bounded by configurable byte and record
  limits; staging uses a private per-query directory and is removed on success,
  failure, abort, early exit, and close.
- SFTP host keys are verified by exact key blob, SHA256 fingerprint, or a
  matching `known_hosts` entry; there is no trust-any-host option. `known_hosts`
  files are read at connect time and bounded to 1 MiB. Rake does not check the
  file's owner or permissions: operators must keep configured `known_hosts` files
  writable only by trusted accounts.
- PostgreSQL passwords resolve through the secret provider or inline
  configuration, are never logged, and TLS certificate verification is on by
  default; disabling it is explicit and documented as insecure.
- Database values are bound, never interpolated. PostgreSQL errors expose
  SQLSTATE and the operation, not driver messages that can contain SQL or row
  values.
- REST requests are confined to a configured base URL and optional path
  prefixes; absolute URLs, dot segments, and encoded separators are rejected.
  Redirects are refused by default and never cross origins. Plain HTTP and
  mutating methods require explicit opt-in. Request/response bodies, pages, and
  records are bounded, and auth values resolve from secret references.
- Query parameters are bound, never interpolated; the DuckDB adapter accepts
  exactly one read-only `SELECT`, disables extension auto-install/auto-load, and
  locks DuckDB filesystem access to explicit allowed directories (the OS
  temporary directory by default). SQL table functions cannot read other files.
- Cancellation propagates through staging, queries, database clients, and HTTP
  body reads and releases resources.
- Flow stages release upstream streams on completion, failure, and cancellation;
  item values are kept out of error context.
- Embedded execution runs only explicitly registered handlers. No request can
  select code to load, `eval`, or dynamically import.
- Isolated execution validates every worker message strictly, rejects oversized
  lines, negotiates the protocol version, bounds collected items, counts and
  discards stderr, and terminates the child on every exit path.
- An isolated worker is started only from an absolute operator-configured path;
  execution input never controls the worker executable or arguments.
- The CLI loads its compiled-in connectors plus any modules explicitly passed
  with repeated `--plugin` flags; the command line is the allow-list, and each
  loaded module executes with the caller's privileges. A configuration file can
  select from that registry but cannot name a package to import.
- CLI secrets resolve from environment variables named in the configuration;
  values are never written to disk or printed. Errors include a stable code and
  redacted context, not stack traces or raw values.
- CLI JSON input is bounded to 1 MiB, streamed items are bounded, and configuration
  files are rejected above 1 MiB or on unknown properties.

These properties are covered by tests where implemented. See
`docs/implementation/STATUS.md` for what is currently verified.

## Not yet in place

Remote execution does not exist yet. When it is added, TLS, authentication,
authorization, isolation restrictions, and remote protocol guarantees must be
implemented and tested before it is described as stable. Query staging and
**isolated child processes are not hardened sandboxes**: a worker inherits the
parent environment, filesystem, and network. Strong isolation of untrusted
worker code requires OS/container restrictions configured by the operator.
PostgreSQL SQL text is trusted application input, and the REST connector is a
policy boundary rather than a network sandbox: an operator who configures a
broad base URL still exposes that origin to application code. Application code
must never control connector configuration. DuckDB's filesystem confinement
prevents access outside allowed directories, but it does not make untrusted SQL
safe: trusted SQL can read any file inside those directories and can still be
made arbitrarily expensive.
