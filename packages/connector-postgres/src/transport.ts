import { isRakeError, RakeError } from "@rake/connector-sdk";
import { Pool, type PoolClient } from "pg";
import Cursor from "pg-cursor";
import type {
  ExecuteResult,
  PostgresRow,
  TransactionIsolationLevel,
  TransactionResult,
} from "./operations.js";

/** Connection settings resolved from connector configuration. */
export interface PostgresConnectOptions {
  readonly host: string;
  readonly port: number;
  readonly database: string;
  readonly user: string;
  readonly password: string | undefined;
  readonly ssl: boolean;
  readonly sslRejectUnauthorized: boolean;
  readonly maxConnections: number;
  readonly connectionTimeoutMs: number;
  readonly idleTimeoutMs: number;
  readonly statementTimeoutMs: number;
  readonly batchSize: number;
  readonly applicationName: string;
}

export interface PostgresQueryOptions {
  readonly text: string;
  readonly values: readonly unknown[];
  readonly signal: AbortSignal;
}

export interface PostgresExecuteOptions {
  readonly text: string;
  readonly values: readonly unknown[];
  readonly signal: AbortSignal;
}

export interface PostgresTransactionOptions {
  readonly statements: readonly { readonly text: string; readonly values: readonly unknown[] }[];
  readonly isolationLevel: TransactionIsolationLevel | undefined;
  readonly readOnly: boolean;
  readonly maxRowsPerStatement: number;
  readonly signal: AbortSignal;
}

/**
 * Database boundary. The connector depends on this interface so its behaviour
 * can be tested without a live server; `pgTransportFactory` is the production
 * implementation.
 */
export interface PostgresTransport {
  connect(signal?: AbortSignal): Promise<void>;
  query(options: PostgresQueryOptions): AsyncIterable<PostgresRow>;
  execute(options: PostgresExecuteOptions): Promise<ExecuteResult>;
  transaction(options: PostgresTransactionOptions): Promise<TransactionResult>;
  healthCheck(): Promise<void>;
  close(): Promise<void>;
}

export type PostgresTransportFactory = (options: PostgresConnectOptions) => PostgresTransport;

function sqlState(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string") {
      return code;
    }
  }
  return undefined;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function abortedError(cause?: unknown): RakeError {
  return new RakeError("RAKE_ABORTED", "PostgreSQL operation was aborted", {
    ...(cause === undefined ? {} : { cause }),
  });
}

/**
 * Wraps a driver error. The message is intentionally generic: PostgreSQL error
 * messages, details, and SQL text can contain row data, so only the SQLSTATE is
 * exposed in the Rake error context.
 */
function normalizeDriverError(error: unknown, operation: string): RakeError {
  if (isRakeError(error)) {
    return error;
  }
  const state = sqlState(error);
  if (state === "57014" || /timeout/iu.test(errorMessage(error))) {
    return new RakeError("RAKE_TIMEOUT", "PostgreSQL operation timed out", {
      cause: error,
      context: { operation, ...(state === undefined ? {} : { sqlState: state }) },
    });
  }
  return new RakeError("RAKE_OPERATION_FAILED", "PostgreSQL operation failed", {
    cause: error,
    context: { operation, ...(state === undefined ? {} : { sqlState: state }) },
  });
}

class PgTransport implements PostgresTransport {
  readonly #options: PostgresConnectOptions;
  #pool: Pool | undefined;

  constructor(options: PostgresConnectOptions) {
    this.#options = options;
  }

  async connect(signal?: AbortSignal): Promise<void> {
    if (this.#pool !== undefined) {
      return;
    }
    const options = this.#options;
    const pool = new Pool({
      host: options.host,
      port: options.port,
      database: options.database,
      user: options.user,
      ...(options.password === undefined ? {} : { password: options.password }),
      max: options.maxConnections,
      connectionTimeoutMillis: options.connectionTimeoutMs,
      idleTimeoutMillis: options.idleTimeoutMs,
      statement_timeout: options.statementTimeoutMs,
      application_name: options.applicationName,
      allowExitOnIdle: true,
      ...(options.ssl ? { ssl: { rejectUnauthorized: options.sslRejectUnauthorized } } : {}),
    });
    // Idle clients can emit `error` when the server drops the connection. An
    // unhandled event would crash the host process; the affected query still
    // fails on its own, and the pool replaces the broken client.
    pool.on("error", () => undefined);

    const onAbort = (): void => {
      void pool.end().catch(() => undefined);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      await pool.query(this.#timedQuery("SELECT 1", []));
    } catch (error) {
      await pool.end().catch(() => undefined);
      throw signal?.aborted === true ? abortedError(error) : normalizeDriverError(error, "connect");
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
    this.#pool = pool;
  }

  async *#query(options: PostgresQueryOptions): AsyncGenerator<PostgresRow, void, undefined> {
    const pool = this.#requirePool();
    let client: PoolClient;
    try {
      client = await pool.connect();
    } catch (error) {
      throw normalizeDriverError(error, "query");
    }

    let released = false;
    let failed = false;
    let clientError: Error | undefined;
    const release = (destroy: boolean): void => {
      if (!released) {
        released = true;
        client.release(destroy);
      }
    };
    const onAbort = (): void => {
      // Destroying the connection is the only portable way to stop a cursor
      // that is waiting on the server. The pool replaces the connection later.
      release(true);
    };
    options.signal.addEventListener("abort", onAbort, { once: true });

    // pg-pool removes its idle error listener while a client is checked out, so
    // an unexpected disconnect would otherwise emit an unhandled 'error' and
    // crash the host process. Keep a listener for the whole checkout and use it
    // to wake a cursor read that the driver leaves pending after disconnection.
    let rejectClientError!: (error: Error) => void;
    const clientErrorPromise = new Promise<never>((_resolve, reject) => {
      rejectClientError = reject;
    });
    // The rejection is observed inside the generator; attach a no-op handler so
    // an early disconnect before the first read cannot surface as unhandled.
    clientErrorPromise.catch(() => undefined);
    const onClientError = (error: Error): void => {
      if (clientError === undefined) {
        clientError = error;
        rejectClientError(error);
      }
    };
    client.on("error", onClientError);

    // `pg`'s built-in `query_timeout` clears its timer through the ordinary
    // query callback, which pg-cursor never calls. Own the timer here and clear
    // it on every exit so completed scans cannot keep the process alive.
    let timeoutError: RakeError | undefined;
    let rejectTimeout!: (error: Error) => void;
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      rejectTimeout = reject;
    });
    // Observe the rejection when the timer fires while the consumer is paused
    // between rows; the next loop iteration surfaces `timeoutError`.
    timeoutPromise.catch(() => undefined);
    const timeoutTimer = setTimeout(() => {
      timeoutError = new RakeError("RAKE_TIMEOUT", "PostgreSQL operation timed out", {
        context: { operation: "query" },
      });
      rejectTimeout(timeoutError);
    }, this.#options.statementTimeoutMs);
    timeoutTimer.unref();

    let cursor: Cursor<PostgresRow> | undefined;
    try {
      if (options.signal.aborted) {
        throw abortedError();
      }
      // pg-cursor defaults to object rows keyed by column name; its typings only
      // expose the alternative `rowMode: "array"`.
      cursor = client.query(new Cursor<PostgresRow>(options.text, [...options.values]));
      while (true) {
        if (options.signal.aborted) {
          throw abortedError();
        }
        if (timeoutError !== undefined) {
          throw timeoutError;
        }
        if (clientError !== undefined) {
          throw clientError;
        }
        const batch = await Promise.race([
          cursor.read(this.#options.batchSize),
          clientErrorPromise,
          timeoutPromise,
        ]);
        if (batch.length === 0) {
          return;
        }
        for (const row of batch) {
          if (options.signal.aborted) {
            throw abortedError();
          }
          yield row;
        }
      }
    } catch (error) {
      failed = true;
      if (options.signal.aborted) {
        throw abortedError(error);
      }
      if (timeoutError !== undefined) {
        throw timeoutError;
      }
      throw normalizeDriverError(error, "query");
    } finally {
      clearTimeout(timeoutTimer);
      options.signal.removeEventListener("abort", onAbort);
      if (!released) {
        if (!failed && clientError === undefined) {
          try {
            // A close on a connection the server already dropped waits for a
            // readyForQuery that never arrives; race it with the disconnect.
            await Promise.race([
              cursor === undefined ? Promise.resolve() : cursor.close(),
              clientErrorPromise,
            ]);
          } catch {
            failed = true;
          }
        }
        release(failed || clientError !== undefined);
      }
      client.removeListener("error", onClientError);
    }
  }

  query(options: PostgresQueryOptions): AsyncIterable<PostgresRow> {
    return this.#query(options);
  }

  async execute(options: PostgresExecuteOptions): Promise<ExecuteResult> {
    const pool = this.#requirePool();
    let client: PoolClient;
    try {
      client = await pool.connect();
    } catch (error) {
      throw normalizeDriverError(error, "execute");
    }

    let released = false;
    const release = (destroy: boolean): void => {
      if (!released) {
        released = true;
        client.release(destroy);
      }
    };
    const onAbort = (): void => {
      release(true);
    };
    options.signal.addEventListener("abort", onAbort, { once: true });
    // pg-pool only listens for errors on idle clients. Keep a listener while
    // this client is checked out so a dropped connection cannot crash the host
    // process; the in-flight query rejects on its own.
    const onClientError = (): void => undefined;
    client.on("error", onClientError);

    try {
      if (options.signal.aborted) {
        throw abortedError();
      }
      const result = await client.query<PostgresRow>(
        this.#timedQuery(options.text, options.values),
      );
      if (options.signal.aborted) {
        throw abortedError();
      }
      return {
        command: result.command,
        rowCount: result.rowCount ?? result.rows.length,
      };
    } catch (error) {
      if (options.signal.aborted) {
        throw abortedError(error);
      }
      throw normalizeDriverError(error, "execute");
    } finally {
      options.signal.removeEventListener("abort", onAbort);
      if (!released) {
        release(false);
      }
      client.removeListener("error", onClientError);
    }
  }

  async transaction(options: PostgresTransactionOptions): Promise<TransactionResult> {
    const pool = this.#requirePool();
    let client: PoolClient;
    try {
      client = await pool.connect();
    } catch (error) {
      throw normalizeDriverError(error, "transaction");
    }

    let released = false;
    const release = (destroy: boolean): void => {
      if (!released) {
        released = true;
        client.release(destroy);
      }
    };
    const onAbort = (): void => {
      // Closing the client is what actually rolls the transaction back; an
      // open transaction cannot survive its connection.
      release(true);
    };
    options.signal.addEventListener("abort", onAbort, { once: true });
    // See execute: keep an error listener for the whole checkout.
    const onClientError = (): void => undefined;
    client.on("error", onClientError);

    try {
      if (options.signal.aborted) {
        throw abortedError();
      }
      const modes: string[] = [];
      if (options.isolationLevel !== undefined) {
        modes.push(`ISOLATION LEVEL ${options.isolationLevel.toUpperCase()}`);
      }
      if (options.readOnly) {
        modes.push("READ ONLY");
      }
      await client.query(
        this.#timedQuery(modes.length === 0 ? "BEGIN" : `BEGIN ${modes.join(" ")}`, []),
      );

      const statements: ExecuteResult[] = [];
      for (const statement of options.statements) {
        if (options.signal.aborted) {
          throw abortedError();
        }
        const result = await client.query<PostgresRow>(
          this.#timedQuery(statement.text, statement.values),
        );
        const rowCount = result.rowCount ?? result.rows.length;
        if (rowCount > options.maxRowsPerStatement) {
          throw new RakeError(
            "RAKE_LIMIT_EXCEEDED",
            `PostgreSQL transaction statement exceeded maxExecuteRows (${String(options.maxRowsPerStatement)})`,
            { context: { limit: options.maxRowsPerStatement, rowCount } },
          );
        }
        statements.push({ command: result.command, rowCount });
      }

      if (options.signal.aborted) {
        throw abortedError();
      }
      await client.query(this.#timedQuery("COMMIT", []));
      return { statements };
    } catch (error) {
      if (!released) {
        try {
          await client.query(this.#timedQuery("ROLLBACK", []));
        } catch {
          // The connection may already be broken; releasing it below discards
          // it. The original failure is the useful error.
        }
      }
      if (options.signal.aborted) {
        throw abortedError(error);
      }
      throw normalizeDriverError(error, "transaction");
    } finally {
      options.signal.removeEventListener("abort", onAbort);
      if (!released) {
        release(false);
      }
      client.removeListener("error", onClientError);
    }
  }

  async healthCheck(): Promise<void> {
    const pool = this.#requirePool();
    try {
      await pool.query(this.#timedQuery("SELECT 1", []));
    } catch (error) {
      throw normalizeDriverError(error, "healthCheck");
    }
  }

  async close(): Promise<void> {
    const pool = this.#pool;
    this.#pool = undefined;
    if (pool !== undefined) {
      await pool.end();
    }
  }

  #timedQuery(text: string, values: readonly unknown[]) {
    return {
      text,
      values: [...values],
      query_timeout: this.#options.statementTimeoutMs,
    };
  }

  #requirePool(): Pool {
    if (this.#pool === undefined) {
      throw new RakeError("RAKE_CONNECTION_FAILED", "PostgreSQL transport is not connected");
    }
    return this.#pool;
  }
}

/** Production transport backed by `pg` and `pg-cursor`. */
export const pgTransportFactory: PostgresTransportFactory = (options) => new PgTransport(options);
