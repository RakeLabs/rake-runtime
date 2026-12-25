/**
 * @rake/connector-sdk
 *
 * Public connector contract: manifests, capabilities, contexts, errors,
 * invocation helpers, and the conformance kit.
 */

export {
  type CapabilityId,
  hasCapability,
  isKnownCapability,
  KNOWN_CAPABILITIES,
  type KnownCapability,
  missingCapabilities,
} from "./capabilities.js";
export {
  type ConformanceCheck,
  type ConformanceOptions,
  type ConformanceReport,
  runConnectorConformance,
} from "./conformance.js";
export {
  type ConfigValidator,
  type ConnectorDefinition,
  type ConnectorFactory,
  type ConnectorInstance,
  defineConnector,
  isConnectorFactory,
} from "./connector.js";

export type {
  ConnectorContext,
  HealthStatus,
  HealthStatusState,
  OperationContext,
  ResourceLimits,
  SecretAccessor,
} from "./context.js";

export {
  assertRakeError,
  isRakeError,
  RAKE_ERROR_CODES,
  RakeError,
  type RakeErrorCode,
  type RakeErrorOptions,
  type SerializedRakeError,
  toRakeError,
} from "./errors.js";

export type { InvokeOptions, OperationInvoker } from "./invoker.js";

export { type LogFields, type Logger, type LogLevel, silentLogger } from "./logger.js";

export {
  assertValidManifest,
  type ConnectorFamily,
  type ConnectorManifest,
  defineOperation,
  findDuplicates,
  type JsonSchema,
  type OperationDefinition,
} from "./manifest.js";

export {
  isSensitiveKey,
  REDACTED,
  redact,
  redactFields,
  redactUrlCredentials,
} from "./redact.js";

export {
  CONNECTOR_API_VERSION,
  isApiVersionCompatible,
  type ParsedVersion,
  parseVersion,
} from "./version.js";
