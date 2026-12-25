/**
 * CLI configuration: a strict JSON document that names an explicit subset of
 * allow-listed connectors, named sources, and secret references resolved from
 * environment variables.
 *
 * The CLI never loads connector packages named by configuration, and secret
 * values are never read from the file itself.
 */

import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import type { ConnectorFactory, SecretAccessor } from "@rake/connector-sdk";
import { RakeError } from "@rake/connector-sdk";
import { z } from "zod";
import { BUILT_IN_CONNECTORS, type ConnectorRegistry } from "./registry.js";

/** Refuse config files larger than this, before parsing. */
export const MAX_CONFIG_BYTES = 1024 * 1024;

const sourceNameSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9._-]+$/, "invalid source name");

const sourceSchema = z
  .object({
    connector: z.string().min(1).max(64),
    config: z.unknown().optional(),
    connect: z.enum(["lazy", "eager"]).optional(),
  })
  .strict();

const secretReferenceSchema = z
  .object({
    env: z
      .string()
      .min(1)
      .max(256)
      .regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "invalid environment variable name"),
  })
  .strict();

/** Strict shape of a CLI configuration file. */
export const cliConfigSchema = z
  .object({
    connectors: z.array(z.string().min(1).max(64)).max(32).optional(),
    sources: z.record(sourceNameSchema, sourceSchema).optional(),
    secrets: z.record(z.string().min(1).max(256), secretReferenceSchema).optional(),
    defaultTimeoutMs: z
      .number()
      .int()
      .min(1)
      .max(24 * 60 * 60 * 1000)
      .optional(),
  })
  .strict();

export type CliConfig = z.output<typeof cliConfigSchema>;
export type CliSourceConfig = z.output<typeof sourceSchema>;

export interface PreparedConfig {
  readonly config: CliConfig;
  /** Connector ids the config is allowed to use, sorted for determinism. */
  readonly connectorIds: readonly string[];
  /** Factories, in the same order as `connectorIds`. */
  readonly factories: readonly ConnectorFactory[];
  readonly sources: Readonly<Record<string, CliSourceConfig>>;
}

function zodError(error: z.ZodError, message: string): RakeError {
  return new RakeError("RAKE_CONFIG_INVALID", message, {
    cause: error,
    context: {
      issues: error.issues.map((issue) => ({
        path: issue.path.join("."),
        message: issue.message,
      })),
    },
  });
}

/** Parses and structurally validates a CLI configuration document. */
export function parseCliConfig(input: unknown): CliConfig {
  const result = cliConfigSchema.safeParse(input);
  if (!result.success) {
    throw zodError(result.error, "Configuration does not match the CLI schema");
  }
  return result.data;
}

function allowedConnectorIds(config: CliConfig, registry: ConnectorRegistry): readonly string[] {
  if (config.connectors === undefined) {
    return Object.keys(registry).sort();
  }
  const seen = new Set<string>();
  for (const id of config.connectors) {
    if (seen.has(id)) {
      throw new RakeError("RAKE_CONFIG_INVALID", `Duplicate connector id "${id}"`, {
        context: { connector: id },
      });
    }
    seen.add(id);
  }
  return [...config.connectors].sort();
}

/**
 * Resolves allow-listed factories, validates every source's connector config,
 * and returns the runtime-ready pieces. No connection is opened.
 */
export function prepareConfig(
  input: unknown,
  registry: ConnectorRegistry = BUILT_IN_CONNECTORS,
): PreparedConfig {
  const config = parseCliConfig(input);
  const connectorIds = allowedConnectorIds(config, registry);
  const factories: ConnectorFactory[] = [];
  for (const id of connectorIds) {
    const factory = registry[id];
    if (factory === undefined) {
      throw new RakeError("RAKE_CONNECTOR_NOT_FOUND", `Unknown allow-listed connector "${id}"`, {
        context: { connector: id, available: Object.keys(registry).sort() },
      });
    }
    factories.push(factory);
  }

  const sources = config.sources ?? {};
  const allowed = new Set(connectorIds);
  for (const [name, source] of Object.entries(sources)) {
    if (!allowed.has(source.connector)) {
      throw new RakeError(
        "RAKE_CONFIG_INVALID",
        `Source "${name}" uses connector "${source.connector}", which is not in the config allow-list`,
        { context: { source: name, connector: source.connector, allowed: connectorIds } },
      );
    }
    const factory = registry[source.connector];
    if (factory === undefined) {
      throw new RakeError("RAKE_CONNECTOR_NOT_FOUND", `Unknown connector "${source.connector}"`, {
        context: { source: name, connector: source.connector },
      });
    }
    try {
      factory.validateConfig(source.config ?? {});
    } catch (error) {
      if (error instanceof RakeError) {
        throw new RakeError(error.code, error.message, {
          cause: error,
          context: {
            source: name,
            connector: source.connector,
            ...error.context,
          },
        });
      }
      throw new RakeError(
        "RAKE_CONFIG_INVALID",
        `Invalid configuration for source "${name}" (connector "${source.connector}")`,
        { cause: error, context: { source: name, connector: source.connector } },
      );
    }
  }

  return { config, connectorIds, factories, sources };
}

/** Resolves a user-supplied config path against the CLI working directory. */
export function resolveConfigPath(cwd: string, configPath: string): string {
  return path.resolve(cwd, configPath);
}

/** Reads and parses one configuration file with a byte bound. */
export async function readConfigFile(filePath: string): Promise<unknown> {
  let size: number;
  try {
    const info = await stat(filePath);
    if (!info.isFile()) {
      throw new RakeError("RAKE_CONFIG_INVALID", "Configuration path is not a file", {
        context: { path: filePath },
      });
    }
    size = info.size;
  } catch (error) {
    if (error instanceof RakeError) {
      throw error;
    }
    throw new RakeError("RAKE_CONFIG_INVALID", "Could not read configuration file", {
      cause: error,
      context: { path: filePath },
    });
  }
  if (size > MAX_CONFIG_BYTES) {
    throw new RakeError(
      "RAKE_CONFIG_INVALID",
      `Configuration file exceeds ${String(MAX_CONFIG_BYTES)} bytes`,
      { context: { path: filePath, bytes: size, limit: MAX_CONFIG_BYTES } },
    );
  }

  let text: string;
  try {
    text = await readFile(filePath, "utf8");
  } catch (error) {
    throw new RakeError("RAKE_CONFIG_INVALID", "Could not read configuration file", {
      cause: error,
      context: { path: filePath },
    });
  }

  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    throw new RakeError("RAKE_CONFIG_INVALID", "Configuration file is not valid JSON", {
      cause: error,
      context: { path: filePath },
    });
  }
}

/** Loads a config file and prepares it for use. */
export async function loadConfig(
  cwd: string,
  configPath: string,
  registry: ConnectorRegistry = BUILT_IN_CONNECTORS,
): Promise<PreparedConfig> {
  const absolute = resolveConfigPath(cwd, configPath);
  const input = await readConfigFile(absolute);
  return prepareConfig(input, registry);
}

/**
 * Builds a secret provider that reads values from environment variables named in
 * the config. Missing variables and unknown references fail closed, and no value
 * is ever placed in an error.
 */
export function createEnvSecretAccessor(
  secrets: CliConfig["secrets"],
  env: NodeJS.ProcessEnv = process.env,
): SecretAccessor {
  const references = secrets ?? {};
  return {
    get(reference: string): string {
      const entry = references[reference];
      if (entry === undefined) {
        throw new RakeError(
          "RAKE_CONFIG_INVALID",
          `No environment mapping for secret reference "${reference}"`,
          { context: { reference } },
        );
      }
      const value = env[entry.env];
      if (value === undefined || value.length === 0) {
        throw new RakeError(
          "RAKE_CONFIG_INVALID",
          `Environment variable for secret reference "${reference}" is not set`,
          { context: { reference, env: entry.env } },
        );
      }
      return value;
    },
  };
}
