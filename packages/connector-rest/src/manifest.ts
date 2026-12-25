import {
  CONNECTOR_API_VERSION,
  type ConnectorManifest,
  defineOperation,
  type JsonSchema,
  type OperationDefinition,
} from "@rake/connector-sdk";
import { z } from "zod";
import { restConfigValidator } from "./config.js";
import { paginateInputSchema, requestInputSchema } from "./operations.js";

export const restCapabilities = ["api.request", "api.paginate"] as const;

function toJsonSchema(schema: z.ZodType): JsonSchema {
  return z.toJSONSchema(schema, { unrepresentable: "any" }) as JsonSchema;
}

const operations: readonly OperationDefinition[] = [
  defineOperation({
    name: "request",
    description: "Issue one policy-bounded HTTP request and return the decoded response.",
    requiredCapabilities: ["api.request"],
    streaming: false,
    inputSchema: toJsonSchema(requestInputSchema),
  }),
  defineOperation({
    name: "paginate",
    description: "Read paginated JSON records from a policy-bounded endpoint.",
    requiredCapabilities: ["api.paginate"],
    streaming: true,
    inputSchema: toJsonSchema(paginateInputSchema),
  }),
];

export const restManifest: ConnectorManifest = {
  id: "rest",
  name: "REST API",
  version: "0.0.0",
  apiVersion: CONNECTOR_API_VERSION,
  family: "api",
  capabilities: restCapabilities,
  configSchema: restConfigValidator.toJsonSchema(),
  operations,
};
