# cli example

Runs the `@rake/cli` against a synthetic local CSV: validates configuration,
lists the source, and runs a SQL aggregation.

## Run

From the repository root:

```bash
pnpm install
pnpm build
pnpm --filter @rake/example-cli start
pnpm --filter @rake/example-cli list-files
pnpm --filter @rake/example-cli query
```

The filesystem source root is `.`, so the CLI must run with this example
directory as its working directory (the pnpm scripts do).

Expected query output:

```text
columns=team,n strategy=staged-scan
{"team":"data","n":"1"}
{"team":"platform","n":"2"}
rows 2
```

The first `columns=` line and the final `rows` line are diagnostics on stderr;
the JSON objects are JSON Lines on stdout. Counts are serialized as strings
because the query engine returns them as big integers.

All data is synthetic.
