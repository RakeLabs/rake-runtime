# Examples

Every example uses synthetic data and runs against this workspace after
`pnpm install && pnpm build`.

| Example                                        | What it proves                                                                                                                                    |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`filesystem-list`](./filesystem-list)         | Create a runtime, register the filesystem connector, list a directory recursively, and stream a file in bounded chunks.                           |
| [`file-query`](./file-query)                   | Stage local CSV and JSONL datasets and join them with SQL through the DuckDB adapter; optionally use an SFTP dataset via `RAKE_SFTP_*` variables. |
| [`postgres-scan-query`](./postgres-scan-query) | Join a caller-described PostgreSQL scan with a local CSV, with an offline CSV snapshot fallback when `RAKE_POSTGRES_*` is unset.                  |
| [`flow-execution`](./flow-execution)           | Compose bounded flow transforms and run embedded and isolated execution providers over synthetic orders.                                          |
| [`cli`](./cli)                                 | Validate a CLI configuration, list a source, and run a SQL aggregation with `@rake/cli`.                                                          |

Run any example with `pnpm --filter @rake/example-<name> start`. See each
example's README for prerequisites and expected output.

New examples must remain runnable offline, use synthetic data only, and avoid
claims beyond what the packages implement.
