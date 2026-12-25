import { type ConnectorContext, type OperationContext, RakeError } from "@rake/connector-sdk";
import { expect } from "vitest";
import { type PostgresConfig, postgresConfigValidator } from "../src/config.js";
import type { ExecuteResult, PostgresRow, TransactionResult } from "../src/operations.js";
import { SCAN_COLUMNS_SQL } from "../src/scan.js";
import type {
  PostgresConnectOptions,
  PostgresExecuteOptions,
  PostgresQueryOptions,
  PostgresTransactionOptions,
  PostgresTransport,
  PostgresTransportFactory,
} from "../src/transport.js";

export interface LogEntry {
  readonly level: "debug" | "info" | "warn" | "error";
  readonly message: string;
  readonly fields: Readonly<Record<string, unknown>> | undefined;
}

export interface TestContext extends OperationContext {
  readonly logs: LogEntry[];
}

export function makeConfig(overrides: Record<string, unknown> = {}): PostgresConfig {
  return postgresConfigValidator.parse({
    host: "db.example.test",
    database: "app",
    user: "rake",
    password: "hunter2",
    ...overrides,
  });
}

export interface ContextOptions {
  readonly secrets?: Readonly<Record<string, string>>;
  readonly signal?: AbortSignal;
  readonly operation?: string;
  readonly maxRecords?: number;
}

export function makeContext(options: ContextOptions = {}): TestContext {
  const secrets = options.secrets ?? {};
  const logs: LogEntry[] = [];
  const record =
    (level: LogEntry["level"]) =>
    (message: string, fields?: Readonly<Record<string, unknown>>): void => {
      logs.push({ level, message, fields });
    };
  const context: TestContext = {
    sourceName: "test",
    signal: options.signal ?? new AbortController().signal,
    logger: {
      debug: record("debug"),
      info: record("info"),
      warn: record("warn"),
      error: record("error"),
    },
    secrets: {
      get(reference: string): string {
        const value = secrets[reference];
        if (value === undefined) {
          throw new RakeError("RAKE_CONFIG_INVALID", `Missing test secret ${reference}`);
        }
        return value;
      },
    },
    limits: options.maxRecords === undefined ? {} : { maxRecords: options.maxRecords },
    correlationId: "test",
    timeoutMs: undefined,
    operation: options.operation ?? "test",
    deadline: undefined,
    logs,
  };
  return context;
}

/** Narrows an operation context to the connector context it extends. */
export function asConnectorContext(context: OperationContext): ConnectorContext {
  return context;
}

export interface FakeTransportOptions {
  readonly rows?: readonly PostgresRow[];
  readonly scanColumns?: readonly string[];
  readonly connectError?: unknown;
  readonly queryError?: unknown;
  readonly executeResult?: ExecuteResult;
  readonly executeError?: unknown;
  readonly transactionResult?: TransactionResult;
  readonly transactionError?: unknown;
  readonly healthError?: unknown;
}

export class FakeTransport implements PostgresTransport {
  readonly options: PostgresConnectOptions;
  readonly #fake: FakeTransportOptions;
  connected = false;
  closeCount = 0;
  queryFinished = 0;
  connectSignal: AbortSignal | undefined;
  readonly queryCalls: PostgresQueryOptions[] = [];
  readonly executeCalls: PostgresExecuteOptions[] = [];
  readonly transactionCalls: PostgresTransactionOptions[] = [];

  constructor(options: PostgresConnectOptions, fake: FakeTransportOptions) {
    this.options = options;
    this.#fake = fake;
  }

  async connect(signal?: AbortSignal): Promise<void> {
    this.connectSignal = signal;
    if (this.#fake.connectError !== undefined) {
      throw this.#fake.connectError;
    }
    this.connected = true;
  }

  async *#query(options: PostgresQueryOptions): AsyncGenerator<PostgresRow, void, undefined> {
    this.queryCalls.push(options);
    try {
      if (this.#fake.queryError !== undefined) {
        throw this.#fake.queryError;
      }
      if (options.text === SCAN_COLUMNS_SQL) {
        for (const column of this.#fake.scanColumns ?? []) {
          await Promise.resolve();
          if (options.signal.aborted) {
            throw new RakeError("RAKE_ABORTED", "Fake query was aborted");
          }
          yield { column_name: column };
        }
        return;
      }
      for (const row of this.#fake.rows ?? []) {
        await Promise.resolve();
        if (options.signal.aborted) {
          throw new RakeError("RAKE_ABORTED", "Fake query was aborted");
        }
        yield row;
      }
    } finally {
      this.queryFinished += 1;
    }
  }

  query(options: PostgresQueryOptions): AsyncIterable<PostgresRow> {
    return this.#query(options);
  }

  async execute(options: PostgresExecuteOptions): Promise<ExecuteResult> {
    this.executeCalls.push(options);
    if (this.#fake.executeError !== undefined) {
      throw this.#fake.executeError;
    }
    return this.#fake.executeResult ?? { command: "OK", rowCount: 0 };
  }

  async transaction(options: PostgresTransactionOptions): Promise<TransactionResult> {
    this.transactionCalls.push(options);
    if (this.#fake.transactionError !== undefined) {
      throw this.#fake.transactionError;
    }
    return this.#fake.transactionResult ?? { statements: [] };
  }

  async healthCheck(): Promise<void> {
    if (this.#fake.healthError !== undefined) {
      throw this.#fake.healthError;
    }
  }

  async close(): Promise<void> {
    this.closeCount += 1;
    this.connected = false;
  }
}

export interface FakeTransportFactoryHandle {
  readonly factory: PostgresTransportFactory;
  readonly transports: FakeTransport[];
  readonly options: PostgresConnectOptions[];
}

export function createFakeTransportFactory(
  fake: FakeTransportOptions = {},
): FakeTransportFactoryHandle {
  const transports: FakeTransport[] = [];
  const options: PostgresConnectOptions[] = [];
  const factory: PostgresTransportFactory = (connectOptions) => {
    options.push(connectOptions);
    const transport = new FakeTransport(connectOptions, fake);
    transports.push(transport);
    return transport;
  };
  return { factory, transports, options };
}

export async function expectCode(run: () => Promise<unknown>, code: string): Promise<void> {
  try {
    await run();
  } catch (error) {
    expect(error).toBeInstanceOf(RakeError);
    expect((error as RakeError).code).toBe(code);
    return;
  }
  throw new Error(`Expected rejection with ${code}`);
}
