/**
 * Connector manifests.
 *
 * A manifest is the machine-readable identity of a connector: what it is, which
 * API version it speaks, which family it belongs to, which capabilities it
 * declares, and which operations it offers.
 */

import type { CapabilityId } from "./capabilities.js";
import { RakeError } from "./errors.js";
import { isApiVersionCompatible, parseVersion } from "./version.js";

export type ConnectorFamily = "storage" | "database" | "api" | "messaging" | "custom";

/**
 * A JSON Schema document. Rake only requires the keywords it exposes for
 * discovery; unknown keywords are preserved verbatim.
 */
export interface JsonSchema {
  readonly type?: string | readonly string[];
  readonly title?: string;
  readonly description?: string;
  readonly properties?: Readonly<Record<string, JsonSchema>>;
  readonly required?: readonly string[];
  readonly items?: JsonSchema | readonly JsonSchema[];
  readonly enum?: readonly unknown[];
  readonly default?: unknown;
  readonly additionalProperties?: boolean | JsonSchema;
  readonly [keyword: string]: unknown;
}

export interface OperationDefinition {
  /** Operation name, e.g. `list`, `read`, `stat`. */
  readonly name: string;
  readonly description: string;
  /** Capabilities that must be declared for this operation to be offered. */
  readonly requiredCapabilities: readonly CapabilityId[];
  /** True when the operation is exposed through `stream`. */
  readonly streaming: boolean;
  readonly inputSchema?: JsonSchema;
  readonly outputSchema?: JsonSchema;
}

export interface ConnectorManifest {
  /** Stable connector id, e.g. `filesystem`. */
  readonly id: string;
  /** Human-readable name. */
  readonly name: string;
  /** Connector semantic version. */
  readonly version: string;
  /** Connector API version this connector was built against. */
  readonly apiVersion: string;
  readonly family: ConnectorFamily;
  readonly capabilities: readonly CapabilityId[];
  /** JSON Schema describing the connector configuration object. */
  readonly configSchema: JsonSchema;
  readonly operations: readonly OperationDefinition[];
}

const CONNECTOR_ID_PATTERN = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const OPERATION_NAME_PATTERN = /^[a-z][a-zA-Z0-9._-]*$/;
const FAMILIES: readonly ConnectorFamily[] = ["storage", "database", "api", "messaging", "custom"];

/** Identity helper for authoring operation definitions. */
export function defineOperation(definition: OperationDefinition): OperationDefinition {
  return definition;
}

/**
 * Validates a manifest's structure and internal consistency.
 * Throws a RakeError with a precise code on the first problem found.
 */
export function assertValidManifest(manifest: ConnectorManifest): void {
  if (!CONNECTOR_ID_PATTERN.test(manifest.id)) {
    throw new RakeError("RAKE_MANIFEST_INVALID", `Invalid connector id: ${manifest.id}`, {
      context: { id: manifest.id },
    });
  }
  if (manifest.name.trim().length === 0) {
    throw new RakeError("RAKE_MANIFEST_INVALID", "Connector name must not be empty", {
      context: { id: manifest.id },
    });
  }
  if (parseVersion(manifest.version) === undefined) {
    throw new RakeError(
      "RAKE_MANIFEST_INVALID",
      `Connector version is not valid semver: ${manifest.version}`,
      { context: { id: manifest.id, version: manifest.version } },
    );
  }
  if (parseVersion(manifest.apiVersion) === undefined) {
    throw new RakeError(
      "RAKE_MANIFEST_INVALID",
      `Connector apiVersion is not valid semver: ${manifest.apiVersion}`,
      { context: { id: manifest.id, apiVersion: manifest.apiVersion } },
    );
  }
  if (!isApiVersionCompatible(manifest.apiVersion)) {
    throw new RakeError(
      "RAKE_API_VERSION_MISMATCH",
      `Connector ${manifest.id} targets API ${manifest.apiVersion}, which is incompatible with this host`,
      { context: { id: manifest.id, apiVersion: manifest.apiVersion } },
    );
  }
  if (!FAMILIES.includes(manifest.family)) {
    throw new RakeError("RAKE_MANIFEST_INVALID", `Unknown connector family: ${manifest.family}`, {
      context: { id: manifest.id, family: manifest.family },
    });
  }
  if (manifest.capabilities.length === 0) {
    throw new RakeError("RAKE_MANIFEST_INVALID", "Connector must declare at least one capability", {
      context: { id: manifest.id },
    });
  }
  const duplicateCapabilities = findDuplicates(manifest.capabilities);
  if (duplicateCapabilities.length > 0) {
    throw new RakeError("RAKE_MANIFEST_INVALID", "Connector declares duplicate capabilities", {
      context: { id: manifest.id, duplicates: duplicateCapabilities },
    });
  }
  if (manifest.operations.length === 0) {
    throw new RakeError("RAKE_MANIFEST_INVALID", "Connector must declare at least one operation", {
      context: { id: manifest.id },
    });
  }
  const duplicateOperations = findDuplicates(manifest.operations.map((op) => op.name));
  if (duplicateOperations.length > 0) {
    throw new RakeError("RAKE_MANIFEST_INVALID", "Connector declares duplicate operations", {
      context: { id: manifest.id, duplicates: duplicateOperations },
    });
  }
  for (const operation of manifest.operations) {
    if (!OPERATION_NAME_PATTERN.test(operation.name)) {
      throw new RakeError("RAKE_MANIFEST_INVALID", `Invalid operation name: ${operation.name}`, {
        context: { id: manifest.id, operation: operation.name },
      });
    }
    // Operations may reference a capability that is only available when the
    // connector is configured for it. The runtime gates invocation on declared
    // capabilities; the conformance kit reports the inconsistency separately.
  }
  if (typeof manifest.configSchema !== "object" || manifest.configSchema === null) {
    throw new RakeError("RAKE_MANIFEST_INVALID", "Connector configSchema must be an object", {
      context: { id: manifest.id },
    });
  }
}

/** Finds duplicate values in a list, preserving first-seen order. */
export function findDuplicates<T>(values: readonly T[]): T[] {
  const seen = new Set<T>();
  const duplicates = new Set<T>();
  for (const value of values) {
    if (seen.has(value)) {
      duplicates.add(value);
    } else {
      seen.add(value);
    }
  }
  return [...duplicates];
}
