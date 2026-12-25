/**
 * Explicit connector plugin loading.
 *
 * A module is imported only when the operator lists it both as a plugin and in
 * the allow-list. Nothing is discovered from configuration, directories, or
 * manifests. Importing a module executes its code, so this function is a
 * convenience around that explicit decision, not a sandbox.
 */

import { isAbsolute, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  type ConnectorFactory,
  isConnectorFactory,
  type Logger,
  RakeError,
  silentLogger,
} from "@rake/connector-sdk";

/** One explicitly requested connector module. */
export interface ConnectorPlugin {
  /** Module specifier: a package name, absolute path, or relative path. */
  readonly module: string;
  /** Named export holding a `ConnectorFactory`. Defaults to `connector`. */
  readonly export?: string;
}

export interface ConnectorPluginOptions {
  /**
   * Exact module specifiers the operator permits. Every requested plugin must
   * also appear here, after resolving relative paths against `baseDirectory`.
   */
  readonly allow: readonly string[];
  /** Base directory for relative module and allow-list entries. Defaults to cwd. */
  readonly baseDirectory?: string;
  /** Redaction-aware logger for non-fatal diagnostics. Defaults to silent. */
  readonly logger?: Logger;
}

interface ResolvedSpecifier {
  /** Stable comparison key for the allow-list. */
  readonly key: string;
  /** Value handed to dynamic `import()`. */
  readonly importTarget: string;
}

function invalid(message: string, context: Readonly<Record<string, unknown>> = {}): RakeError {
  return new RakeError("RAKE_CONFIG_INVALID", message, { context });
}

function nonEmpty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && !value.includes("\0");
}

function isRelativeSpecifier(specifier: string): boolean {
  return specifier.startsWith(".") || isAbsolute(specifier);
}

function fileKey(path: string): string {
  const absolute = resolve(path);
  return `file:${process.platform === "win32" ? absolute.toLowerCase() : absolute}`;
}

function resolveSpecifier(specifier: string, baseDirectory: string): ResolvedSpecifier {
  if (isRelativeSpecifier(specifier)) {
    const absolute = resolve(baseDirectory, specifier);
    return { key: fileKey(absolute), importTarget: pathToFileURL(absolute).href };
  }
  if (specifier.startsWith("file:")) {
    let absolute: string;
    try {
      absolute = fileURLToPath(specifier);
    } catch {
      throw invalid("Connector plugin file URL is invalid", { reason: "invalid-url" });
    }
    return { key: fileKey(absolute), importTarget: pathToFileURL(absolute).href };
  }
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/u.test(specifier)) {
    throw invalid("Connector plugins must be package names or file paths", {
      reason: "unsupported-specifier",
    });
  }
  return { key: `bare:${specifier}`, importTarget: specifier };
}

function parsePlugin(value: unknown, index: number): ConnectorPlugin {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw invalid(`Connector plugin entry ${String(index)} must be an object`, { index });
  }
  const record = value as Record<string, unknown>;
  for (const property of Object.keys(record)) {
    if (property !== "module" && property !== "export") {
      throw invalid(`Connector plugin entry ${String(index)} has an unknown property`, {
        index,
        property,
      });
    }
  }
  if (!nonEmpty(record.module) || record.module.length > 2048) {
    throw invalid(`Connector plugin entry ${String(index)} has an invalid module`, { index });
  }
  if (
    record.export !== undefined &&
    (!nonEmpty(record.export) || !/^[A-Za-z_$][A-Za-z0-9_$]*$/u.test(record.export))
  ) {
    throw invalid(`Connector plugin entry ${String(index)} has an invalid export name`, { index });
  }
  return {
    module: record.module,
    ...(record.export === undefined ? {} : { export: record.export }),
  };
}

function allowedKeys(options: ConnectorPluginOptions, baseDirectory: string): ReadonlySet<string> {
  if (!Array.isArray(options.allow)) {
    throw invalid("Connector plugin allow-list must be an array");
  }
  const keys = new Set<string>();
  for (const entry of options.allow) {
    if (!nonEmpty(entry) || entry.length > 2048) {
      throw invalid("Connector plugin allow-list entries must be non-empty specifiers");
    }
    keys.add(resolveSpecifier(entry, baseDirectory).key);
  }
  return keys;
}

/**
 * Loads explicitly requested connector factories.
 *
 * The same module may appear only once, and every requested module must be in
 * `allow`. Import failures, missing exports, invalid factories, and duplicate
 * connector ids fail with `RAKE_CONFIG_INVALID`. No module is imported before
 * its allow-list check passes, and no discovered or configured module is
 * imported implicitly.
 */
export async function loadConnectorPlugins(
  plugins: readonly ConnectorPlugin[],
  options: ConnectorPluginOptions,
): Promise<readonly ConnectorFactory[]> {
  if (!Array.isArray(plugins)) {
    throw invalid("Connector plugins must be an array");
  }
  if (typeof options !== "object" || options === null) {
    throw invalid("Connector plugin options are required");
  }
  const configuredBase = options.baseDirectory ?? process.cwd();
  if (!nonEmpty(configuredBase) || !isAbsolute(configuredBase)) {
    throw invalid("Connector plugin baseDirectory must be an absolute path");
  }
  const baseDirectory = resolve(configuredBase);
  const allow = allowedKeys(options, baseDirectory);
  const logger = options.logger ?? silentLogger;

  const seenModules = new Set<string>();
  const seenIds = new Map<string, string>();
  const factories: ConnectorFactory[] = [];

  for (const [index, raw] of plugins.entries()) {
    const plugin = parsePlugin(raw, index);
    const resolved = resolveSpecifier(plugin.module, baseDirectory);
    if (!allow.has(resolved.key)) {
      throw invalid("Connector plugin module is not in the allow-list", {
        module: plugin.module,
        reason: "not-allow-listed",
      });
    }
    if (seenModules.has(resolved.key)) {
      throw invalid("Connector plugin module is listed more than once", {
        module: plugin.module,
        reason: "duplicate-module",
      });
    }
    seenModules.add(resolved.key);

    let imported: Record<string, unknown>;
    try {
      imported = (await import(resolved.importTarget)) as Record<string, unknown>;
    } catch (error) {
      throw new RakeError("RAKE_CONFIG_INVALID", "Failed to import connector plugin module", {
        cause: error,
        context: { module: plugin.module, reason: "import-failed" },
      });
    }

    const exportName = plugin.export ?? "connector";
    const exported = imported[exportName];
    if (exported === undefined) {
      throw invalid("Connector plugin module does not export a connector factory", {
        module: plugin.module,
        export: exportName,
        reason: "missing-export",
      });
    }
    if (!isConnectorFactory(exported)) {
      throw invalid("Connector plugin export is not a valid connector factory", {
        module: plugin.module,
        export: exportName,
        reason: "invalid-export",
      });
    }

    const id = exported.manifest.id;
    const previous = seenIds.get(id);
    if (previous !== undefined) {
      throw invalid(`Connector plugin id "${id}" is provided by more than one module`, {
        connector: id,
        module: plugin.module,
        reason: "duplicate-connector",
      });
    }
    seenIds.set(id, plugin.module);
    logger.debug("Loaded connector plugin", { connector: id, module: plugin.module });
    factories.push(exported);
  }

  return factories;
}
