import {
  assertValidManifest,
  type ConnectorContext,
  type ConnectorFactory,
  type ConnectorInstance,
  type HealthStatus,
  type InvokeOptions,
  isRakeError,
  type Logger,
  missingCapabilities,
  type OperationDefinition,
  RakeError,
  type SecretAccessor,
  silentLogger,
} from "@rake/connector-sdk";
import { abortable, createOperationContext, type OperationContextHandle } from "./context.js";
import type { RakeOptions, SourceDefinition } from "./options.js";
import { RakeSource, type SourceRuntime } from "./source.js";

const denyAllSecrets: SecretAccessor = {
  get: (reference: string): never => {
    throw new RakeError(
      "RAKE_CONFIG_INVALID",
      `No secret provider is configured (requested "${reference}")`,
      { context: { reference } },
    );
  },
};

interface SourceEntry {
  readonly name: string;
  readonly definition: SourceDefinition;
  readonly factory: ConnectorFactory;
  readonly controller: AbortController;
  readonly instance: ConnectorInstance;
  connected: boolean;
  connectPromise: Promise<void> | undefined;
}

/**
 * The embedded Rake runtime.
 *
 * Owns named sources, connector instances, lifecycle and capability-gated
 * dispatch. There is no global registry: connectors are passed explicitly and
 * sources are configured by name.
 */
export class Rake {
  readonly #options: RakeOptions;
  readonly #logger: Logger;
  readonly #registry: ReadonlyMap<string, ConnectorFactory>;
  readonly #sources = new Map<string, SourceEntry>();
  #closed = false;

  private constructor(
    registry: ReadonlyMap<string, ConnectorFactory>,
    options: RakeOptions,
    logger: Logger,
  ) {
    this.#registry = registry;
    this.#options = options;
    this.#logger = logger;
  }

  /**
   * Creates and initializes a runtime. Created connector instances are closed
   * if any later step fails.
   */
  static async create(options: RakeOptions): Promise<Rake> {
    const logger = options.logger ?? silentLogger;
    const registry = new Map<string, ConnectorFactory>();

    for (const factory of options.connectors) {
      assertValidManifest(factory.manifest);
      const id = factory.manifest.id;
      if (registry.has(id)) {
        throw new RakeError("RAKE_CONFIG_INVALID", `Duplicate connector id "${id}"`, {
          context: { connector: id },
        });
      }
      registry.set(id, factory);
    }

    const runtime = new Rake(registry, options, logger);
    try {
      await runtime.#initialize();
    } catch (error) {
      try {
        await runtime.close();
      } catch (closeError) {
        logger.error("Cleanup after failed initialization also failed", { error: closeError });
      }
      throw error;
    }
    return runtime;
  }

  /** True once `close()` has completed or begun. */
  get closed(): boolean {
    return this.#closed;
  }

  /** Names of all configured sources, in configuration order. */
  sources(): readonly string[] {
    return [...this.#sources.keys()];
  }

  /** Returns a handle for a configured source. */
  source(name: string): RakeSource {
    this.#assertOpen();
    const entry = this.#sources.get(name);
    if (entry === undefined) {
      throw new RakeError("RAKE_SOURCE_NOT_FOUND", `Unknown source "${name}"`, {
        context: { source: name, available: [...this.#sources.keys()] },
      });
    }
    return new RakeSource(this.#createSourceRuntime(entry));
  }

  /** Closes every connector instance. Idempotent; only the first call throws. */
  async close(): Promise<void> {
    if (this.#closed) {
      return;
    }
    this.#closed = true;

    const errors: unknown[] = [];
    for (const entry of [...this.#sources.values()].reverse()) {
      entry.controller.abort(new RakeError("RAKE_RUNTIME_CLOSED", "Rake runtime closed"));
      try {
        await entry.instance.close();
      } catch (error) {
        errors.push(error);
        this.#logger.error("Failed to close connector instance", {
          source: entry.name,
          error,
        });
      }
    }
    this.#sources.clear();

    if (errors.length > 0) {
      throw new AggregateError(errors, "One or more connector instances failed to close");
    }
  }

  async #initialize(): Promise<void> {
    const sources = this.#options.sources ?? {};
    const defaultMode = this.#options.connect ?? "lazy";
    const created: SourceEntry[] = [];

    try {
      for (const [name, definition] of Object.entries(sources)) {
        if (this.#sources.has(name)) {
          throw new RakeError("RAKE_SOURCE_ALREADY_EXISTS", `Duplicate source name "${name}"`, {
            context: { source: name },
          });
        }
        const factory = this.#registry.get(definition.connector);
        if (factory === undefined) {
          throw new RakeError(
            "RAKE_CONNECTOR_NOT_FOUND",
            `Source "${name}" references unknown connector "${definition.connector}"`,
            {
              context: {
                source: name,
                connector: definition.connector,
                available: [...this.#registry.keys()],
              },
            },
          );
        }

        const controller = new AbortController();
        const instance = await factory.create(
          definition.config ?? {},
          this.#baseContext(name, controller.signal),
        );

        const entry: SourceEntry = {
          name,
          definition,
          factory,
          controller,
          instance,
          connected: false,
          connectPromise: undefined,
        };
        created.push(entry);
        this.#sources.set(name, entry);

        const mode = definition.connect ?? defaultMode;
        if (mode === "eager") {
          await this.#connectEntry(entry);
        }
      }
    } catch (error) {
      for (const entry of [...created].reverse()) {
        entry.controller.abort(
          new RakeError("RAKE_RUNTIME_CLOSED", "Runtime initialization failed"),
        );
        try {
          await entry.instance.close();
        } catch (closeError) {
          this.#logger.error("Failed to close connector during rollback", {
            source: entry.name,
            error: closeError,
          });
        }
      }
      this.#sources.clear();
      throw isRakeError(error)
        ? error
        : new RakeError("RAKE_CONFIG_INVALID", "Failed to initialize Rake runtime", {
            cause: error,
          });
    }
  }

  #baseContext(name: string, signal: AbortSignal): ConnectorContext {
    return {
      sourceName: name,
      signal,
      logger: this.#logger,
      secrets: this.#options.secrets ?? denyAllSecrets,
      limits: this.#options.limits ?? {},
      correlationId: `source:${name}`,
      timeoutMs: this.#options.defaultTimeoutMs,
    };
  }

  async #connectEntry(entry: SourceEntry): Promise<void> {
    if (entry.connected) {
      return;
    }
    if (entry.connectPromise === undefined) {
      // Deferring into a resolved promise turns synchronous connector throws
      // into rejections, so the error is normalized like any other failure.
      const attempt = Promise.resolve().then(() =>
        entry.instance.connect(this.#baseContext(entry.name, entry.controller.signal)),
      );
      entry.connectPromise = attempt
        .then(() => {
          entry.connected = true;
        })
        .catch((error: unknown) => {
          throw new RakeError(
            "RAKE_CONNECTION_FAILED",
            `Failed to connect source "${entry.name}"`,
            {
              cause: error,
              context: {
                source: entry.name,
                connector: entry.factory.manifest.id,
                // Keep the stable cause code so callers can tell a bad
                // credential or configuration apart from an unreachable
                // server without exposing cause messages or secret values.
                ...(isRakeError(error) ? { causeCode: error.code } : {}),
              },
            },
          );
        })
        .finally(() => {
          entry.connectPromise = undefined;
        });
    }
    await entry.connectPromise;
  }

  #createSourceRuntime(entry: SourceEntry): SourceRuntime {
    return {
      name: entry.name,
      manifest: entry.factory.manifest,
      capabilities: entry.factory.manifest.capabilities,
      connect: () => this.#connectEntry(entry),
      healthCheck: () => this.#healthCheck(entry),
      execute: (operation, input, options) => this.#execute(entry, operation, input, options),
      stream: (operation, input, options) => this.#stream(entry, operation, input, options),
    };
  }

  #requireOperation(entry: SourceEntry, operation: string): OperationDefinition {
    const manifest = entry.factory.manifest;
    const definition = manifest.operations.find((candidate) => candidate.name === operation);
    if (definition === undefined) {
      throw new RakeError(
        "RAKE_OPERATION_UNSUPPORTED",
        `Source "${entry.name}" does not support operation "${operation}"`,
        {
          context: {
            source: entry.name,
            connector: manifest.id,
            operation,
            available: manifest.operations.map((candidate) => candidate.name),
          },
        },
      );
    }
    const missing = missingCapabilities(manifest.capabilities, definition.requiredCapabilities);
    if (missing.length > 0) {
      throw new RakeError(
        "RAKE_CAPABILITY_UNSUPPORTED",
        `Source "${entry.name}" is missing capabilities required by "${operation}"`,
        { context: { source: entry.name, operation, missing } },
      );
    }
    return definition;
  }

  #operationContext(
    entry: SourceEntry,
    operation: string,
    options: InvokeOptions | undefined,
  ): OperationContextHandle {
    return createOperationContext({
      base: this.#baseContext(entry.name, entry.controller.signal),
      operation,
      options,
      defaultTimeoutMs: this.#options.defaultTimeoutMs,
    });
  }

  #mapError(
    error: unknown,
    entry: SourceEntry,
    definition: OperationDefinition,
    handle: OperationContextHandle,
  ): RakeError {
    if (isRakeError(error)) {
      return error;
    }
    if (handle.context.signal.aborted) {
      return handle.toError();
    }
    return new RakeError(
      "RAKE_OPERATION_FAILED",
      `Operation "${definition.name}" on source "${entry.name}" failed`,
      {
        cause: error,
        context: {
          source: entry.name,
          connector: entry.factory.manifest.id,
          operation: definition.name,
        },
      },
    );
  }

  async #execute(
    entry: SourceEntry,
    operation: string,
    input: unknown,
    options: InvokeOptions | undefined,
  ): Promise<unknown> {
    this.#assertOpen();
    const definition = this.#requireOperation(entry, operation);
    const handle = this.#operationContext(entry, operation, options);
    try {
      await this.#connectEntry(entry);
      if (handle.context.signal.aborted) {
        throw handle.toError();
      }
      return await abortable(entry.instance.execute(operation, input, handle.context), handle);
    } catch (error) {
      throw this.#mapError(error, entry, definition, handle);
    }
  }

  #stream(
    entry: SourceEntry,
    operation: string,
    input: unknown,
    options: InvokeOptions | undefined,
  ): AsyncIterable<unknown> {
    const runtime = this;
    return {
      async *[Symbol.asyncIterator](): AsyncIterator<unknown> {
        runtime.#assertOpen();
        const definition = runtime.#requireOperation(entry, operation);
        if (!definition.streaming) {
          throw new RakeError(
            "RAKE_OPERATION_UNSUPPORTED",
            `Operation "${operation}" on source "${entry.name}" is not streaming`,
            { context: { source: entry.name, operation } },
          );
        }
        const streamFn = entry.instance.stream;
        if (streamFn === undefined) {
          throw new RakeError(
            "RAKE_OPERATION_UNSUPPORTED",
            `Connector "${entry.factory.manifest.id}" does not implement streaming`,
            { context: { source: entry.name, operation } },
          );
        }

        const handle = runtime.#operationContext(entry, operation, options);
        try {
          await runtime.#connectEntry(entry);
          if (handle.context.signal.aborted) {
            throw handle.toError();
          }
          for await (const item of streamFn.call(
            entry.instance,
            operation,
            input,
            handle.context,
          )) {
            if (handle.context.signal.aborted) {
              throw handle.toError();
            }
            yield item;
          }
        } catch (error) {
          throw runtime.#mapError(error, entry, definition, handle);
        }
      },
    };
  }

  async #healthCheck(entry: SourceEntry): Promise<HealthStatus> {
    this.#assertOpen();
    await this.#connectEntry(entry);
    return entry.instance.healthCheck(this.#baseContext(entry.name, entry.controller.signal));
  }

  #assertOpen(): void {
    if (this.#closed) {
      throw new RakeError("RAKE_RUNTIME_CLOSED", "Rake runtime is closed");
    }
  }
}
