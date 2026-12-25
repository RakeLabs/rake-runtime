import {
  type CapabilityId,
  type ConfigValidator,
  type ConnectorFactory,
  type ConnectorInstance,
  defineConnector,
  RakeError,
} from "@rake/connector-sdk";

export interface TestConfig {
  readonly failConnect?: boolean;
  /** Throw a `RakeError` instead of a plain error from connect. */
  readonly typedConnectFailure?: boolean;
  readonly failExecute?: boolean;
  readonly delayMs?: number;
  readonly onClose?: () => void;
}

export interface TestConnectorHandle {
  readonly factory: ConnectorFactory;
  readonly closedCount: () => number;
  readonly connectCount: () => number;
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(new RakeError("RAKE_ABORTED", "aborted before delay"));
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new RakeError("RAKE_ABORTED", "aborted during delay"));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

const validator: ConfigValidator<TestConfig> = {
  parse(input: unknown): TestConfig {
    if (typeof input !== "object" || input === null) {
      throw new RakeError("RAKE_CONFIG_INVALID", "test config must be an object");
    }
    return input as TestConfig;
  },
  toJsonSchema: () => ({ type: "object" }),
};

export function makeTestConnector(
  options: {
    readonly id?: string;
    readonly capabilities?: readonly CapabilityId[];
    readonly includeConditionalOperation?: boolean;
  } = {},
): TestConnectorHandle {
  const id = options.id ?? "test";
  const capabilities = options.capabilities ?? ["storage.list"];
  let closed = 0;
  let connects = 0;

  const operations = [
    { name: "echo", description: "Echo input", requiredCapabilities: [], streaming: false },
    { name: "fail", description: "Always fails", requiredCapabilities: [], streaming: false },
    { name: "slow", description: "Waits", requiredCapabilities: [], streaming: false },
    { name: "stream", description: "Streams items", requiredCapabilities: [], streaming: true },
    ...(options.includeConditionalOperation === true
      ? [
          {
            name: "needs-write",
            description: "Conditional operation",
            requiredCapabilities: ["storage.write"],
            streaming: false,
          },
        ]
      : []),
  ];

  const factory = defineConnector<TestConfig>({
    id,
    name: "Test Connector",
    version: "1.0.0",
    family: "storage",
    capabilities,
    operations,
    configValidator: validator,
    create: (config): ConnectorInstance => ({
      connect: async () => {
        connects += 1;
        if (config.failConnect === true) {
          throw config.typedConnectFailure === true
            ? new RakeError("RAKE_CONFIG_INVALID", "connect misconfigured")
            : new Error("connect failed");
        }
      },
      execute: async (operation, input, context) => {
        if (operation === "echo") {
          return input;
        }
        if (operation === "fail") {
          throw new Error("execute failed");
        }
        if (operation === "slow") {
          await delay(config.delayMs ?? 1000, context.signal);
          return "done";
        }
        throw new RakeError("RAKE_OPERATION_UNSUPPORTED", `Unsupported operation ${operation}`);
      },
      stream: async function* (operation) {
        if (operation !== "stream") {
          throw new RakeError("RAKE_OPERATION_UNSUPPORTED", `Unsupported stream ${operation}`);
        }
        yield "a";
        yield "b";
        yield "c";
      },
      healthCheck: async () => ({ status: "healthy" }),
      close: async () => {
        closed += 1;
        config.onClose?.();
      },
    }),
  });

  return {
    factory,
    closedCount: () => closed,
    connectCount: () => connects,
  };
}
