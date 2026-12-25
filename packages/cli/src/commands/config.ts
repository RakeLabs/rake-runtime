/**
 * `rake config validate` — load a config file and validate it without
 * connecting to any source.
 */

import { getBoolean, requireString, type ParsedFlags } from "../args.js";
import { loadConfig } from "../config.js";
import type { CliIo } from "../io.js";
import { toJsonText } from "../output.js";
import { registryFromFlags } from "../plugins.js";

/** Validates structure, allow-list, and each source's connector configuration. */
export async function configValidate(io: CliIo, flags: ParsedFlags): Promise<void> {
  const configPath = requireString(flags, "config");
  const registry = await registryFromFlags(flags, io);
  const prepared = await loadConfig(io.cwd, configPath, registry);

  const sources = Object.entries(prepared.sources).map(([name, source]) => ({
    name,
    connector: source.connector,
  }));
  const secretReferences = Object.keys(prepared.config.secrets ?? {}).sort();

  if (getBoolean(flags, "json")) {
    io.stdout(
      toJsonText(
        {
          valid: true,
          connectors: prepared.connectorIds,
          sources,
          secretReferences,
        },
        true,
      ),
    );
    return;
  }

  io.stdout("Configuration OK");
  io.stdout(`connectors: ${prepared.connectorIds.join(", ")}`);
  io.stdout(
    `sources: ${
      sources.length === 0
        ? "(none)"
        : sources.map((source) => `${source.name} (${source.connector})`).join(", ")
    }`,
  );
  io.stdout(`secrets: ${String(secretReferences.length)} reference(s)`);
}
