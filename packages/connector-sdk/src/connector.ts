/**
 * Connector authoring contract.
 *
 * Connectors are defined with `defineConnector`, which validates the manifest
 * eagerly and hides the type-erasure boundary used by the runtime.
 */

import type { CapabilityId } from "./capabilities.js";
import type { ConnectorContext, HealthStatus, OperationContext } from "./context.js";
import { RakeError } from "./errors.js";
import type {
  ConnectorFamily,
  ConnectorManifest,
  JsonSchema,
  OperationDefinition,
} from "./manifest.js";
import { assertValidManifest } from "./manifest.js";
import { CONNECTOR_API_VERSION } from "./version.js";

/**
 * Validates untrusted configuration. Implementations typically wrap a schema
 * library (for example Zod) and expose the same shape as JSON Schema.
 */
export interface ConfigValidator<TConfig> {
  /** Parses input, throwing a RakeError (or library error) when invalid. */
  parse(input: unknown): TConfig;
  /** Returns the JSON Schema form for discovery and documentation. */
  toJsonSchema(): JsonSchema;
}

/** A live connector instance, owned by the runtime. */
export interface ConnectorInstance {
  /** Optional self-description. The runtime uses the factory manifest. */
  readonly manifest?: ConnectorManifest;
  /** Establishes the underlying connection. Must be safe to call once. */
  connect(context: ConnectorContext): Promise<void>;
  /** Executes a non-streaming operation. */
  execute(operation: string, input: unknown, context: OperationContext): Promise<unknown>;
  /** Executes a streaming operation. Omit when the connector has no streaming ops. */
  stream?(operation: string, input: unknown, context: OperationContext): AsyncIterable<unknown>;
  /** Reports current health. Must not throw for a merely unhealthy source. */
  healthCheck(context: ConnectorContext): Promise<HealthStatus>;
  /** Releases all resources. Must be idempotent. */
  close(): Promise<void>;
}

/** Definition supplied by a connector author. */
export interface ConnectorDefinition<TConfig> {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly family: ConnectorFamily;
  readonly capabilities: readonly CapabilityId[];
  readonly operations: readonly OperationDefinition[];
  readonly configValidator: ConfigValidator<TConfig>;
  create(
    config: TConfig,
    context: ConnectorContext,
  ): ConnectorInstance | Promise<ConnectorInstance>;
}

/**
 * Runtime-facing connector factory. Configuration is validated before `create`
 * is called, so `create` always receives a parsed config.
 */
export interface ConnectorFactory {
  readonly manifest: ConnectorManifest;
  /** Validates and returns the parsed configuration, or throws. */
  validateConfig(input: unknown): unknown;
  /** Creates a connector instance. Does not connect it. */
  create(config: unknown, context: ConnectorContext): Promise<ConnectorInstance>;
}

/**
 * Returns true when `value` has the runtime-facing factory shape created by
 * `defineConnector`. The manifest is validated; returned factories are safe to
 * register. This checks shape only and cannot prove what the module does.
 */
export function isConnectorFactory(value: unknown): value is ConnectorFactory {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const candidate = value as {
    readonly manifest?: unknown;
    readonly validateConfig?: unknown;
    readonly create?: unknown;
  };
  if (typeof candidate.validateConfig !== "function" || typeof candidate.create !== "function") {
    return false;
  }
  if (typeof candidate.manifest !== "object" || candidate.manifest === null) {
    return false;
  }
  try {
    assertValidManifest(candidate.manifest as ConnectorManifest);
  } catch {
    return false;
  }
  return true;
}

/**
 * Defines a connector and returns a validated factory.
 *
 * The generic parameter gives connector authors full type safety inside
 * `create`; the runtime sees a config-erased factory.
 */
export function defineConnector<TConfig>(
  definition: ConnectorDefinition<TConfig>,
): ConnectorFactory {
  const manifest: ConnectorManifest = {
    id: definition.id,
    name: definition.name,
    version: definition.version,
    apiVersion: CONNECTOR_API_VERSION,
    family: definition.family,
    capabilities: definition.capabilities,
    configSchema: definition.configValidator.toJsonSchema(),
    operations: definition.operations,
  };
  assertValidManifest(manifest);

  return Object.freeze({
    manifest,
    validateConfig: (input: unknown): unknown => definition.configValidator.parse(input),
    create: async (config: unknown, context: ConnectorContext): Promise<ConnectorInstance> => {
      const parsed = definition.configValidator.parse(config);
      const instance = await definition.create(parsed, context);
      if (instance.manifest !== undefined && instance.manifest.id !== manifest.id) {
        throw new RakeError(
          "RAKE_MANIFEST_INVALID",
          `Connector instance manifest id ${instance.manifest.id} does not match factory id ${manifest.id}`,
          { context: { factoryId: manifest.id, instanceId: instance.manifest.id } },
        );
      }
      return instance;
    },
  });
}
