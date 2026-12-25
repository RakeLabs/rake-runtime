# postgres-scan-query example

Joins a caller-described PostgreSQL scan with a local CSV through the Rake
runtime and DuckDB. All rows are synthetic.

By default the example runs offline: it stages local CSV snapshots of the same
data. Set `RAKE_POSTGRES_HOST`, `RAKE_POSTGRES_DATABASE`, and
`RAKE_POSTGRES_USER` to run against PostgreSQL instead.

## Run offline

From the repository root:

```bash
pnpm install
pnpm build
pnpm --filter @rake/example-postgres-scan-query start
```

Expected rows:

```text
Grace   20
Linus   12
Ada     10
Alan    7
```

Both datasets report `staged-scan` in this mode.

## Run with PostgreSQL

The example creates a uniquely named table in the `public` schema, inserts five
synthetic orders, scans it with a normalized descriptor, and drops the table in
`finally`. The database role needs permission to create and drop that table.

```bash
RAKE_POSTGRES_HOST=127.0.0.1 \
RAKE_POSTGRES_DATABASE=analytics \
RAKE_POSTGRES_USER=rake_example \
RAKE_POSTGRES_PASSWORD=secret \
pnpm --filter @rake/example-postgres-scan-query start
```

Optional variables are `RAKE_POSTGRES_PORT` (default `5432`),
`RAKE_POSTGRES_PASSWORD`, and `RAKE_POSTGRES_SSL=true`. The password is read
from the environment through a runtime secret provider; inline credentials are
never placed in the configuration object. On PowerShell, set each variable with
`$env:RAKE_POSTGRES_HOST = "..."` before running the command.

In this mode `owners` reports `staged-scan` and `orders` reports `pushdown`. The
scan descriptor projects `person_id` and `amount` and applies
`amount >= 6` in PostgreSQL; DuckDB performs the join and aggregate locally. The
descriptor is supplied explicitly by the caller. Rake does not parse the SQL to
derive it, does not push the join down, and stages scan output as JSON Lines
before local execution.
