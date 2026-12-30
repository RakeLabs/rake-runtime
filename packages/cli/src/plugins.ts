import { loadConnectorPlugins } from "rake-runtime";
import { RakeError } from "rake-connector-sdk";
import { getList, type ParsedFlags } from "./args.js";
import type { CliIo } from "./io.js";
import {
  BUILT_IN_CONNECTORS,
  type ConnectorRegistry,
  mergeConnectorRegistries,
} from "./registry.js";

/**
 * Builds the connector registry for one command.
 *
 * Plugin modules are requested only by repeated `--plugin` command-line flags.
 * The command line is the allow-list; configuration files cannot add modules.
 */
export async function registryFromFlags(flags: ParsedFlags, io: CliIo): Promise<ConnectorRegistry> {
  const modules = getList(flags, "plugin");
  if (modules.length === 0) {
    return BUILT_IN_CONNECTORS;
  }
  const factories = await loadConnectorPlugins(
    modules.map((module) => ({ module })),
    { allow: modules, baseDirectory: io.cwd },
  );
  return mergeConnectorRegistries(BUILT_IN_CONNECTORS, factories);
}

/** Reports a missing connector with the currently available ids. */
export function missingConnector(id: string, registry: ConnectorRegistry): RakeError {
  return new RakeError("RAKE_CONNECTOR_NOT_FOUND", `Unknown allow-listed connector "${id}"`, {
    context: { connector: id, available: Object.keys(registry).sort() },
  });
}
