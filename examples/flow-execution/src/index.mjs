/**
 * Flow and execution example.
 *
 * 1. Runs a bounded, cancellable streaming pipeline over synthetic orders.
 * 2. Executes a streaming handler with the embedded provider.
 * 3. Executes the same shaped request in an isolated child process.
 *
 * Run `pnpm build` first, then `pnpm --filter @rake/example-flow-execution start`.
 */

import { fileURLToPath } from "node:url";
import { createEmbeddedExecutionProvider, createIsolatedExecutionProvider } from "@rake/execution";
import { batch, filter, map, writeToSink } from "@rake/flow";

const orders = [
  { id: "A-1", region: "eu", amount: 12.5 },
  { id: "A-2", region: "us", amount: -4 },
  { id: "A-3", region: "eu", amount: 99 },
  { id: "A-4", region: "ap", amount: 0 },
  { id: "A-5", region: "us", amount: 41.25 },
];

async function* fromArray(values) {
  for (const value of values) {
    yield value;
  }
}

/** Simulates an async enrichment step with bounded concurrency. */
async function enrich(order) {
  await new Promise((resolve) => setTimeout(resolve, 5));
  return { ...order, total: Number((order.amount * 1.2).toFixed(2)) };
}

const batches = [];
await writeToSink(
  batch(
    map(
      filter(fromArray(orders), (order) => order.amount > 0),
      enrich,
      { concurrency: 2 },
    ),
    2,
  ),
  {
    write(items) {
      batches.push(items);
    },
  },
);

console.log("flow batches:", JSON.stringify(batches));

const embedded = createEmbeddedExecutionProvider({
  maxResultItems: 100,
  handlers: {
    totalsByRegion: {
      streaming: true,
      async *handler(input, context) {
        const grouped = new Map();
        const items = Array.isArray(input) ? input : [];
        for (const [index, order] of items.entries()) {
          grouped.set(order.region, (grouped.get(order.region) ?? 0) + order.total);
          context.progress(index + 1, items.length);
          yield { region: order.region, total: order.total };
        }
        context.logger.info("embedded totals ready", { regions: grouped.size });
      },
    },
  },
});

try {
  const events = [];
  for await (const event of embedded.stream({
    operation: "totalsByRegion",
    input: batches.flat(),
  })) {
    events.push(event.type);
  }
  console.log("embedded event sequence:", events.join(" -> "));
} finally {
  await embedded.close();
}

const isolated = createIsolatedExecutionProvider({
  workerPath: process.execPath,
  workerArgs: [fileURLToPath(new URL("./worker.mjs", import.meta.url))],
});

try {
  const result = await isolated.execute({
    operation: "sum",
    input: batches.flat().map((order) => order.total),
  });
  console.log("isolated sum:", result.value, "mode:", result.mode);
} finally {
  await isolated.close();
}
