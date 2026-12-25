import type { ConnectorFactory, Logger, ResourceLimits, SecretAccessor } from "@rake/connector-sdk";

/** How a configured source is connected. */
export type ConnectMode = "lazy" | "eager";

export interface SourceDefinition {
  /** Id of a registered connector. */
  readonly connector: string;
  /** Connector-specific configuration, validated by the connector. */
  readonly config?: unknown;
  /** Overrides the runtime-level connect mode for this source. */
  readonly connect?: ConnectMode;
}

export interface RakeOptions {
  /** Connectors the runtime is allowed to use. Nothing is loaded implicitly. */
  readonly connectors: readonly ConnectorFactory[];
  /** Named sources, keyed by the name callers will use. */
  readonly sources?: Readonly<Record<string, SourceDefinition>>;
  /** Logger used for runtime and connector logging. Defaults to silent. */
  readonly logger?: Logger;
  /** Secret resolver. Without one, secret access fails closed. */
  readonly secrets?: SecretAccessor;
  /** Default resource bounds applied to every operation. */
  readonly limits?: ResourceLimits;
  /** Default operation timeout in milliseconds. */
  readonly defaultTimeoutMs?: number;
  /** Default connect mode for sources. Defaults to `lazy`. */
  readonly connect?: ConnectMode;
}
