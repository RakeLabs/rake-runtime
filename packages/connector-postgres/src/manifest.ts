import {
  CONNECTOR_API_VERSION,
  type ConnectorManifest,
  defineOperation,
  type JsonSchema,
  type OperationDefinition,
} from "@rake/connector-sdk";
import { z } from "zod";
import { postgresConfigValidator } from "./config.js";
import {
  executeInputSchema,
  queryInputSchema,
  schemaInputSchema,
  transactionInputSchema,
} from "./operations.js";
import { scanInputSchema } from "./scan.js";

export const postgresCapabilities = [
  "database.query",
  "database.execute",
  "database.transaction",
  "database.schema",
  "dataset.scan",
] as const;

// `Uint8Array` parameters are valid for the driver but have no JSON Schema
// representation; describe them as unconstrained rather than failing discovery.
function toJsonSchema(schema: z.ZodType): JsonSchema {
  return z.toJSONSchema(schema, { unrepresentable: "any" }) as JsonSchema;
}

const operations: readonly OperationDefinition[] = [
  defineOperation({
    name: "query",
    description: "Stream rows from a parameterized read-only SQL statement.",
    requiredCapabilities: ["database.query"],
    streaming: true,
    inputSchema: toJsonSchema(queryInputSchema),
  }),
  defineOperation({
    name: "execute",
    description: "Run a parameterized statement and return its command tag and row count.",
    requiredCapabilities: ["database.execute"],
    streaming: false,
    inputSchema: toJsonSchema(executeInputSchema),
  }),
  defineOperation({
    name: "transaction",
    description: "Run bounded parameterized statements inside one transaction.",
    requiredCapabilities: ["database.transaction"],
    streaming: false,
    inputSchema: toJsonSchema(transactionInputSchema),
  }),
  defineOperation({
    name: "schema",
    description: "Inspect relations and columns in one schema through pg_catalog.",
    requiredCapabilities: ["database.schema"],
    streaming: false,
    inputSchema: toJsonSchema(schemaInputSchema),
  }),
  defineOperation({
    name: "scan",
    description:
      "Stream rows from one relation using a validated column projection and simple AND predicate conjunction.",
    requiredCapabilities: ["dataset.scan"],
    streaming: true,
    inputSchema: toJsonSchema(scanInputSchema),
  }),
];

export const postgresManifest: ConnectorManifest = {
  id: "postgres",
  name: "PostgreSQL",
  version: "0.0.0",
  apiVersion: CONNECTOR_API_VERSION,
  family: "database",
  capabilities: postgresCapabilities,
  configSchema: postgresConfigValidator.toJsonSchema(),
  operations,
};
