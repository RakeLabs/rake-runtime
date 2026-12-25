# flow-execution example

Runs synthetic orders through a bounded streaming flow and both execution
providers.

## Run

From the repository root:

```bash
pnpm install
pnpm build
pnpm --filter @rake/example-flow-execution start
```

## What it does

1. Filters and enriches synthetic orders with `map` concurrency `2`.
2. Groups them with `batch(2)` and consumes the result with `writeToSink`.
3. Runs an embedded streaming handler and prints its event sequence.
4. Runs a `sum` operation in an isolated child process over the NDJSON protocol.

All data is synthetic. The isolated provider offers process/failure separation,
not a hardened security sandbox.
