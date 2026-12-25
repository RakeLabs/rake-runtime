# Build a Connector

This guide describes the connector contract as implemented by
`@rake/connector-sdk`. It is a draft: the SDK is pre-1.0.

## 1. Create the package

```text
packages/connector-example/
  package.json
  tsconfig.json
  tsconfig.build.json
  src/
    config.ts
    operations.ts
    connector.ts
    index.ts
  test/
    example.test.ts
```

`package.json` depends on the SDK (and a schema library if you want one):

```json
{
  "name": "@rake/connector-example",
  "type": "module",
  "private": true,
  "dependencies": {
    "@rake/connector-sdk": "workspace:*",
    "zod": "^4.6.7"
  }
}
```

## 2. Define configuration validation

```ts
import { type ConfigValidator, type JsonSchema, RakeError } from "@rake/connector-sdk";
import { z } from "zod";

const schema = z.object({ endpoint: z.string().url() }).strict();
export type ExampleConfig = z.infer<typeof schema>;

export const validator: ConfigValidator<ExampleConfig> = {
  parse(input) {
    const result = schema.safeParse(input);
    if (!result.success) {
      throw new RakeError("RAKE_CONFIG_INVALID", "Invalid example configuration", {
        context: { issues: result.error.issues.map((i) => i.message) },
      });
    }
    return result.data;
  },
  toJsonSchema: () => z.toJSONSchema(schema) as JsonSchema,
};
```

## 3. Define operations

Only declare operations you implement, and only the capabilities they need.

```ts
import type { OperationDefinition } from "@rake/connector-sdk";

export const operations: readonly OperationDefinition[] = [
  {
    name: "fetch",
    description: "Fetch a record by id.",
    requiredCapabilities: ["api.request"],
    streaming: false,
  },
];
```

## 4. Implement the instance

```ts
import type { ConnectorContext, ConnectorInstance, OperationContext } from "@rake/connector-sdk";

export class ExampleConnector implements ConnectorInstance {
  #config: ExampleConfig;

  constructor(config: ExampleConfig) {
    this.#config = config;
  }

  async connect(_context: ConnectorContext): Promise<void> {
    // validate reachability, open pools/handles
  }

  async execute(operation: string, input: unknown, context: OperationContext): Promise<unknown> {
    if (operation !== "fetch") {
      throw new RakeError("RAKE_OPERATION_UNSUPPORTED", `Unknown operation ${operation}`);
    }
    context.signal.throwIfAborted();
    // perform work; honour limits and cancellation
    return { id: "example" };
  }

  async healthCheck(_context: ConnectorContext) {
    return { status: "healthy" as const };
  }

  async close(): Promise<void> {
    // release everything; must be idempotent
  }
}
```

Rules:

- Check `context.signal` during long work.
- Respect `context.limits`.
- Never log secret values.
- `close()` must be safe to call twice.
- For streaming operations, implement `stream()` returning an `AsyncIterable`
  and set `streaming: true`.

## 5. Define the factory

```ts
import { defineConnector } from "@rake/connector-sdk";

export const exampleConnector = defineConnector<ExampleConfig>({
  id: "example",
  name: "Example",
  version: "0.0.0",
  family: "api",
  capabilities: ["api.request"],
  operations,
  configValidator: validator,
  create: (config) => new ExampleConnector(config),
});
```

`defineConnector` validates the manifest immediately and erases the config type
at the runtime boundary.

## 6. Add typed helpers (recommended)

```ts
import type { InvokeOptions, OperationInvoker } from "@rake/connector-sdk";

export async function fetchRecord(source: OperationInvoker, id: string, options?: InvokeOptions) {
  return (await source.execute("fetch", { id }, options)) as { id: string };
}
```

Helpers accept `OperationInvoker`, so they work with `RakeSource` without
importing core.

## 7. Test with the conformance kit

```ts
import { runConnectorConformance } from "@rake/connector-sdk";
import { exampleConnector } from "../src/index.js";

it("conforms", async () => {
  const report = await runConnectorConformance(exampleConnector, {
    createConfig: () => ({ endpoint: "https://example.test" }),
    invalidConfigs: [{}, { endpoint: "not a url" }],
  });
  expect(report.passed).toBe(true);
});
```

Then add behaviour tests: success, failure, cancellation, limits, and cleanup.

## 8. Document it

Record capabilities, configuration, operations, limits, and anything not
implemented. Do not advertise a capability the connector does not honour.

## 9. Use it from an application or the CLI

Embedding applications import the factory and pass it explicitly:

```ts
import { loadConnectorPlugins, Rake } from "@rake/core";

const plugins = await loadConnectorPlugins(
  [{ module: "./connectors/example/dist/index.js" }],
  {
    // The same module must appear here before it is imported.
    allow: ["./connectors/example/dist/index.js"],
    baseDirectory: import.meta.dirname,
  },
);

const rake = await Rake.create({
  connectors: plugins,
  sources: {
    example: { connector: "example", config: { endpoint: "https://example.test" } },
  },
});
```

`loadConnectorPlugins` imports nothing implicitly: there is no directory scan,
package-manifest lookup, or configuration-driven loading. The module must export
a factory as the named export `connector` by default; set `export` when it uses
another name. Importing runs module code with the host's privileges, so only
load modules you trust.

The CLI supports the same explicit decision with repeated flags:

```bash
rake connectors list --plugin ./connectors/example/dist/index.js
rake run --config rake.json --source example --operation ping \
  --plugin ./connectors/example/dist/index.js
```

Plugin modules are loaded only from `--plugin`; a configuration file cannot add
one. The module must export `connector`. Loaded plugins join the built-in
registry for that invocation, and a plugin may not replace a built-in id.

If you want a connector compiled into the CLI permanently, add it as a
dependency of `packages/cli` and register it in `packages/cli/src/registry.ts` as
before. That remains a reviewed code change.

## Checklist

- [ ] Manifest validates.
- [ ] Configuration is validated before `create`.
- [ ] Only implemented capabilities are declared.
- [ ] Every operation has a test.
- [ ] Cancellation is honoured.
- [ ] Resources are released on error and on `close()`.
- [ ] Conformance report passes.
- [ ] Docs match behaviour.
- [ ] CLI registration, if any, is explicit and tested (`--plugin` or the
      compiled-in registry).
