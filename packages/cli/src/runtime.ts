/**
 * Builds a runtime from a prepared CLI configuration.
 *
 * The runtime receives only allow-listed connector factories. Secret references
 * resolve from environment variables; missing values fail closed.
 */

import { Rake, type SourceDefinition } from "rake-runtime";
import { createEnvSecretAccessor, type PreparedConfig } from "./config.js";
import type { CliIo } from "./io.js";

/** Creates and initializes a runtime for one CLI invocation. */
export function createCliRuntime(prepared: PreparedConfig, io: CliIo): Promise<Rake> {
  const sources: Record<string, SourceDefinition> = {};
  for (const [name, source] of Object.entries(prepared.sources)) {
    sources[name] = {
      connector: source.connector,
      ...(source.config === undefined ? {} : { config: source.config }),
      ...(source.connect === undefined ? {} : { connect: source.connect }),
    };
  }

  return Rake.create({
    connectors: prepared.factories,
    sources,
    secrets: createEnvSecretAccessor(prepared.config.secrets, io.env),
    ...(prepared.config.defaultTimeoutMs === undefined
      ? {}
      : { defaultTimeoutMs: prepared.config.defaultTimeoutMs }),
  });
}
