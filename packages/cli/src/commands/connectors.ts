/**
 * `rake connectors` — list and inspect the allow-listed connectors.
 *
 * The registry is a compiled-in allow-list. No configuration file can add a
 * connector package by name.
 */

import type { ConnectorFactory, ConnectorManifest } from "@rake/connector-sdk";
import { getBoolean, requireString, type ParsedFlags } from "../args.js";
import type { CliIo } from "../io.js";
import { toJsonText } from "../output.js";
import { missingConnector, registryFromFlags } from "../plugins.js";
import type { ConnectorRegistry } from "../registry.js";

interface ConnectorReport {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly apiVersion: string;
  readonly family: string;
  readonly capabilities: readonly string[];
  readonly operations: readonly {
    readonly name: string;
    readonly description: string;
    readonly streaming: boolean;
    readonly requiredCapabilities: readonly string[];
  }[];
  readonly configSchema?: ConnectorManifest["configSchema"];
}

function report(manifest: ConnectorManifest, includeSchema: boolean): ConnectorReport {
  return {
    id: manifest.id,
    name: manifest.name,
    version: manifest.version,
    apiVersion: manifest.apiVersion,
    family: manifest.family,
    capabilities: manifest.capabilities,
    operations: manifest.operations.map((operation) => ({
      name: operation.name,
      description: operation.description,
      streaming: operation.streaming,
      requiredCapabilities: operation.requiredCapabilities,
    })),
    ...(includeSchema ? { configSchema: manifest.configSchema } : {}),
  };
}

function factory(registry: ConnectorRegistry, id: string): ConnectorFactory {
  const found = registry[id];
  if (found === undefined) {
    throw missingConnector(id, registry);
  }
  return found;
}

/** Lists every allow-listed connector, including explicitly loaded plugins. */
export async function connectorsList(io: CliIo, flags: ParsedFlags): Promise<void> {
  const registry = await registryFromFlags(flags, io);
  const reports = Object.keys(registry)
    .sort()
    .map((id) => report(factory(registry, id).manifest, false));

  if (getBoolean(flags, "json")) {
    io.stdout(toJsonText({ connectors: reports }, true));
    return;
  }

  io.stdout(`Allow-listed connectors (${String(reports.length)}):`);
  for (const entry of reports) {
    io.stdout("");
    io.stdout(`${entry.id}  ${entry.name}  ${entry.version}`);
    io.stdout(`  family: ${entry.family}`);
    io.stdout(`  api: ${entry.apiVersion}`);
    io.stdout(`  capabilities: ${entry.capabilities.join(", ")}`);
    io.stdout(`  operations: ${entry.operations.map((operation) => operation.name).join(", ")}`);
  }
}

/** Inspects one allow-listed connector, including its config schema. */
export async function connectorsInspect(io: CliIo, flags: ParsedFlags): Promise<void> {
  const registry = await registryFromFlags(flags, io);
  const id = requireString(flags, "id");
  const manifest = factory(registry, id).manifest;
  const detail = report(manifest, true);

  if (getBoolean(flags, "json")) {
    io.stdout(toJsonText({ connector: detail }, true));
    return;
  }

  io.stdout(`${manifest.id}  ${manifest.name}  ${manifest.version}`);
  io.stdout(`family: ${manifest.family}`);
  io.stdout(`api: ${manifest.apiVersion}`);
  io.stdout(`capabilities: ${manifest.capabilities.join(", ")}`);
  io.stdout("operations:");
  for (const operation of manifest.operations) {
    io.stdout(
      `  ${operation.name}${operation.streaming ? " (stream)" : ""} — ${operation.description}`,
    );
    if (operation.requiredCapabilities.length > 0) {
      io.stdout(`    requires: ${operation.requiredCapabilities.join(", ")}`);
    }
  }
  io.stdout("config schema:");
  io.stdout(toJsonText(manifest.configSchema, true));
}
