# file-query example

Stages synthetic CSV and JSONL datasets and joins them with SQL through the
Rake runtime, the query service, and DuckDB. All rows are synthetic.

By default both datasets come from the local filesystem. If the optional SFTP
variables are set, the `orders` dataset is read from a real SFTP server instead.

## Run offline

From the repository root:

```bash
pnpm install
pnpm build
pnpm --filter @rake/example-file-query start
```

Expected output (the engine plan below the rows is abbreviated):

```text
orders source: local (set RAKE_SFTP_* to query a real SFTP server)
engine: duckdb
strategy: staged-scan
staged people: local csv, 5 lines, 69 bytes
staged orders: local jsonl, 5 lines, 203 bytes

data      Grace   20
runtime   Linus   12
platform  Ada     10.5
data      Alan    7.25

engine plan (first lines):
...
```

## Optional SFTP data source

To read `orders.jsonl` from SFTP, place the synthetic `data/orders.jsonl` file
at `<RAKE_SFTP_ROOT>/orders.jsonl` on the server and set:

- `RAKE_SFTP_HOST`
- `RAKE_SFTP_USERNAME`
- `RAKE_SFTP_ROOT` (absolute POSIX remote directory)
- `RAKE_SFTP_PASSWORD` (inline credential for this example only; prefer
  `passwordSecret` in applications)
- `RAKE_SFTP_HOST_KEY` (trusted host-key SHA256 fingerprint in OpenSSH
  `SHA256:...` form)
- `RAKE_SFTP_PORT` (optional, default `22`)

Then run `pnpm --filter @rake/example-file-query start` again. The first line
reports `orders source: sftp` and the `orders` dataset reports `sftp jsonl`.
Host-key verification cannot be disabled.
