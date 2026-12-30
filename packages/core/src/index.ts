/**
 * rake-runtime
 *
 * The embedded Rake runtime: explicit connector registration, named sources,
 * capability-gated dispatch, cancellation, and deterministic cleanup.
 */

export {
  type CapabilityId,
  type ConnectorManifest,
  type HealthStatus,
  type InvokeOptions,
  isRakeError,
  type Logger,
  type OperationContext,
  RAKE_ERROR_CODES,
  RakeError,
  type RakeErrorCode,
} from "rake-connector-sdk";
export { type ConsoleLoggerOptions, createConsoleLogger } from "./logger.js";
export type { ConnectMode, RakeOptions, SourceDefinition } from "./options.js";
export {
  type ConnectorPlugin,
  type ConnectorPluginOptions,
  loadConnectorPlugins,
} from "./plugins.js";
export { Rake } from "./runtime.js";
export { RakeSource, type SourceRuntime } from "./source.js";
