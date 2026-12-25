import {
  CONNECTOR_API_VERSION,
  type ConnectorManifest,
  defineOperation,
  type JsonSchema,
  type OperationDefinition,
} from "@rake/connector-sdk";
import { z } from "zod";
import { sftpConfigValidator } from "./config.js";
import {
  deleteInputSchema,
  listInputSchema,
  readInputSchema,
  statInputSchema,
  writeInputSchema,
} from "./operations.js";

export const sftpCapabilities = [
  "storage.list",
  "storage.stat",
  "storage.read",
  "storage.write",
  "storage.delete",
] as const;

const operations: readonly OperationDefinition[] = [
  defineOperation({
    name: "list",
    description: "List remote entries under a path, optionally recursively.",
    requiredCapabilities: ["storage.list"],
    streaming: false,
    inputSchema: z.toJSONSchema(listInputSchema) as JsonSchema,
  }),
  defineOperation({
    name: "stat",
    description: "Return metadata for a single remote path.",
    requiredCapabilities: ["storage.stat"],
    streaming: false,
    inputSchema: z.toJSONSchema(statInputSchema) as JsonSchema,
  }),
  defineOperation({
    name: "read",
    description: "Stream a regular remote file's bytes, optionally a byte range.",
    requiredCapabilities: ["storage.read"],
    streaming: true,
    inputSchema: z.toJSONSchema(readInputSchema) as JsonSchema,
  }),
  defineOperation({
    name: "write",
    description: "Write UTF-8 or base64 content to a remote file with optional atomic replace.",
    requiredCapabilities: ["storage.write"],
    streaming: false,
    inputSchema: z.toJSONSchema(writeInputSchema) as JsonSchema,
  }),
  defineOperation({
    name: "delete",
    description: "Remove a remote file, symlink, or directory beneath the configured root.",
    requiredCapabilities: ["storage.delete"],
    streaming: false,
    inputSchema: z.toJSONSchema(deleteInputSchema) as JsonSchema,
  }),
];

export const sftpManifest: ConnectorManifest = {
  id: "sftp",
  name: "SFTP",
  version: "0.0.0",
  apiVersion: CONNECTOR_API_VERSION,
  family: "storage",
  capabilities: sftpCapabilities,
  configSchema: sftpConfigValidator.toJsonSchema(),
  operations,
};
