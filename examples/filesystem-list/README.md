# filesystem-list example

Lists and streams synthetic files through the Rake runtime using the local
filesystem connector.

This example is real code against the implemented `@rake/core` and
`@rake/connector-filesystem` packages. It does not demonstrate querying, flows,
execution, or remote sources; see the other examples for those (remote sources
are not implemented).

## Run

From the repository root:

```bash
pnpm install
pnpm build
pnpm --filter @rake/example-filesystem-list start
```

## What it does

1. Creates a runtime with one source named `data`.
2. Prints the connector manifest version and declared capabilities.
3. Recursively lists `./data`.
4. Streams `people.csv` to stdout in bounded chunks.

All data in `./data` is synthetic.
