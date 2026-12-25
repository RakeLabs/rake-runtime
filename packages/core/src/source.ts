import type {
  CapabilityId,
  ConnectorManifest,
  HealthStatus,
  InvokeOptions,
  OperationInvoker,
} from "@rake/connector-sdk";

/**
 * Internal contract the runtime implements for each source. `RakeSource` is a
 * thin, stable public facade over it.
 */
export interface SourceRuntime {
  readonly name: string;
  readonly manifest: ConnectorManifest;
  readonly capabilities: readonly CapabilityId[];
  connect(): Promise<void>;
  execute(operation: string, input: unknown, options?: InvokeOptions): Promise<unknown>;
  stream(operation: string, input: unknown, options?: InvokeOptions): AsyncIterable<unknown>;
  healthCheck(): Promise<HealthStatus>;
}

/** Public handle for a configured source. */
export class RakeSource implements OperationInvoker {
  readonly #runtime: SourceRuntime;

  /** @internal Constructed by `Rake.source()`. */
  constructor(runtime: SourceRuntime) {
    this.#runtime = runtime;
  }

  /** Configured source name. */
  get name(): string {
    return this.#runtime.name;
  }

  /** Connector manifest for this source. */
  get manifest(): ConnectorManifest {
    return this.#runtime.manifest;
  }

  /** Capabilities this source actually supports. */
  capabilities(): readonly CapabilityId[] {
    return this.#runtime.capabilities;
  }

  /** True when this source declares the given capability. */
  supports(capability: CapabilityId): boolean {
    return this.#runtime.capabilities.includes(capability);
  }

  /** Explicitly connects the source (a no-op when already connected). */
  connect(): Promise<void> {
    return this.#runtime.connect();
  }

  /** Executes a non-streaming operation. */
  execute(operation: string, input: unknown, options?: InvokeOptions): Promise<unknown> {
    return this.#runtime.execute(operation, input, options);
  }

  /** Executes a streaming operation. */
  stream(operation: string, input: unknown, options?: InvokeOptions): AsyncIterable<unknown> {
    return this.#runtime.stream(operation, input, options);
  }

  /** Reports source health, connecting first if necessary. */
  healthCheck(): Promise<HealthStatus> {
    return this.#runtime.healthCheck();
  }
}
