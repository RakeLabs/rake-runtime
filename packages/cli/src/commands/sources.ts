/**
 * `rake sources list` and `rake sources health` — inspect configured sources.
 *
 * Listing opens connector instances but never connects. Health checks do
 * connect, so they are a separate, explicit command.
 */

import { RakeError } from "@rake/connector-sdk";
import { getBoolean, requireString, type ParsedFlags } from "../args.js";
import { loadConfig } from "../config.js";
import type { CliIo } from "../io.js";
import { toJsonText } from "../output.js";
import { registryFromFlags } from "../plugins.js";
import { createCliRuntime } from "../runtime.js";

/** Lists configured sources with their actual declared capabilities. */
export async function sourcesList(io: CliIo, flags: ParsedFlags): Promise<void> {
  const registry = await registryFromFlags(flags, io);
  const prepared = await loadConfig(io.cwd, requireString(flags, "config"), registry);
  const runtime = await createCliRuntime(prepared, io);
  try {
    const sources = runtime.sources().map((name) => {
      const source = runtime.source(name);
      return {
        name,
        connector: source.manifest.id,
        capabilities: [...source.capabilities()],
        operations: source.manifest.operations.map((operation) => ({
          name: operation.name,
          streaming: operation.streaming,
        })),
      };
    });

    if (getBoolean(flags, "json")) {
      io.stdout(toJsonText({ sources }, true));
      return;
    }

    if (sources.length === 0) {
      io.stdout("No sources configured");
      return;
    }
    for (const source of sources) {
      io.stdout(`${source.name}  [${source.connector}]`);
      io.stdout(`  capabilities: ${source.capabilities.join(", ")}`);
      io.stdout(`  operations: ${source.operations.map((op) => op.name).join(", ")}`);
    }
  } finally {
    await runtime.close();
  }
}

interface HealthReport {
  readonly name: string;
  readonly status: string;
  readonly message?: string;
}

/** Runs health checks for one source or every configured source. */
export async function sourcesHealth(io: CliIo, flags: ParsedFlags): Promise<void> {
  const registry = await registryFromFlags(flags, io);
  const prepared = await loadConfig(io.cwd, requireString(flags, "config"), registry);
  const requested = flags.get("source");
  if (requested !== undefined && typeof requested !== "string") {
    throw new RakeError("RAKE_INVALID_INPUT", 'Option "--source" requires a value');
  }

  const runtime = await createCliRuntime(prepared, io);
  try {
    const names = requested === undefined ? runtime.sources() : [requested];
    const reports: HealthReport[] = [];
    for (const name of names) {
      const status = await runtime.source(name).healthCheck();
      reports.push({
        name,
        status: status.status,
        ...(status.message === undefined ? {} : { message: status.message }),
      });
    }

    const unhealthy = reports.filter((report) => report.status !== "healthy");
    if (getBoolean(flags, "json")) {
      io.stdout(toJsonText({ healthy: unhealthy.length === 0, sources: reports }, true));
    } else {
      for (const report of reports) {
        io.stdout(
          `${report.name}: ${report.status}${report.message ? ` (${report.message})` : ""}`,
        );
      }
    }

    if (unhealthy.length > 0) {
      throw new RakeError("RAKE_OPERATION_FAILED", "One or more sources are not healthy", {
        context: { sources: unhealthy.map((report) => report.name) },
      });
    }
  } finally {
    await runtime.close();
  }
}
