/**
 * DuckDB adapter for `@rake/query`.
 *
 * The adapter owns one instance and one connection. It registers staged files
 * as views, streams result rows with `yieldRowObjectJs`, and interrupts work
 * with DuckDB's native `interrupt()`.
 */

import { realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import {
  DuckDBInstance,
  type DuckDBConnection,
  type DuckDBResult,
  type DuckDBValue,
  StatementType,
} from "@duckdb/node-api";
import { isRakeError, RakeError } from "@rake/connector-sdk";
import {
  assertCsvOptions,
  assertJsonOptions,
  assertTableName,
  type EngineQueryResult,
  type QueryColumn,
  type QueryEngine,
  type QueryParam,
  type QueryRow,
  type RegisteredTable,
  safeErrorDetail,
} from "@rake/query";

export interface DuckDBQueryEngineOptions {
  /** Database path. Defaults to `:memory:`. */
  readonly databasePath?: string;
  /** DuckDB worker threads. Default: 2. */
  readonly threads?: number;
  /** DuckDB memory limit, e.g. `256MB`. Default: `256MB`. */
  readonly memoryLimit?: string;
  /** Directory DuckDB may use to spill intermediate results. */
  readonly tempDirectory?: string;
  /**
   * Directories DuckDB may read after filesystem access is locked down.
   * Defaults to the OS temporary directory because the query service stages
   * datasets there. Pass the query service's `tempRoot` to narrow access.
   */
  readonly allowedDirectories?: readonly string[];
}

function invalid(message: string): never {
  throw new RakeError("RAKE_QUERY_INVALID", message);
}

function quoteIdentifier(name: string): string {
  assertTableName(name);
  return `"${name}"`;
}

function sqlString(value: string): string {
  if (value.includes("\0")) {
    invalid("SQL string values must not contain a null byte");
  }
  return `'${value.replaceAll("'", "''")}'`;
}

function sqlPath(filePath: string): string {
  return sqlString(filePath.replaceAll("\\", "/"));
}

function readFunction(table: RegisteredTable): string {
  if (table.format === "csv") {
    assertCsvOptions(table.name, table.csv);
    const options = table.csv ?? {};
    // DuckDB silently drops ragged rows when null_padding is false, which
    // loses data without an error. Padding preserves every row; short rows get
    // NULLs and surplus columns are retained as columnN.
    const args = [
      sqlPath(table.filePath),
      `header = ${options.header ?? true}`,
      "null_padding = true",
      // DuckDB's parallel CSV scanner rejects null_padding together with
      // quoted newlines. Serializing the scan keeps both ragged and valid
      // multi-line CSV files readable; see QUERY-ENGINE.md for the tradeoff.
      "parallel = false",
      `delim = ${sqlString(options.delimiter ?? ",")}`,
      `quote = ${sqlString(options.quote ?? '"')}`,
      `escape = ${sqlString(options.escape ?? '"')}`,
      `nullstr = ${sqlString(options.nullString ?? "")}`,
      `all_varchar = ${options.allVarchar ?? false}`,
      `sample_size = ${options.sampleSize ?? 20480}`,
    ];
    return `read_csv_auto(${args.join(", ")})`;
  }

  assertJsonOptions(table.name, table.json);
  const options = table.json ?? {};
  const format = options.format ?? (table.format === "jsonl" ? "newline_delimited" : "auto");
  const args = [sqlPath(table.filePath), `format = ${sqlString(format)}`];
  if (options.maximumObjectSize !== undefined) {
    args.push(`maximum_object_size = ${options.maximumObjectSize}`);
  }
  return `read_json_auto(${args.join(", ")})`;
}

/**
 * Resolves the directories DuckDB may read. Staging defaults to the OS
 * temporary directory, so allowing it by default keeps the engine usable while
 * still denying access to the rest of the filesystem.
 */
async function resolveAllowedDirectories(options: DuckDBQueryEngineOptions): Promise<string[]> {
  const configured = options.allowedDirectories ?? [tmpdir()];
  const directories = configured.map((directory) => {
    if (directory.trim().length === 0) {
      invalid("DuckDB allowedDirectories must not contain empty paths");
    }
    if (directory.includes("\0")) {
      invalid("DuckDB allowedDirectories must not contain a null byte");
    }
    return resolve(directory);
  });
  if (options.tempDirectory !== undefined) {
    directories.push(resolve(options.tempDirectory));
  }
  if (options.databasePath !== undefined && options.databasePath !== ":memory:") {
    directories.push(dirname(resolve(options.databasePath)));
  }

  // Include the physical path as well, because the platform temporary
  // directory can itself be a symlink (for example /var on macOS).
  const real = await Promise.all(
    directories.map(async (directory) => {
      try {
        return await realpath(directory);
      } catch {
        return undefined;
      }
    }),
  );
  return [
    ...new Set([
      ...directories,
      ...real.filter((directory): directory is string => directory !== undefined),
    ]),
  ];
}

class DuckDBEngineResult implements EngineQueryResult {
  readonly columns: readonly QueryColumn[];
  readonly rows: AsyncIterable<QueryRow>;
  readonly #result: DuckDBResult;
  readonly #interrupt: () => void;
  #closed = false;

  constructor(result: DuckDBResult, interrupt: () => void) {
    this.#result = result;
    this.#interrupt = interrupt;
    this.columns = result.columnNames().map((name, index) => ({
      name,
      type: String(result.columnType(index)),
    }));
    this.rows = this.#rows();
  }

  async *#rows(): AsyncGenerator<QueryRow, void, undefined> {
    try {
      for await (const batch of this.#result.yieldRowObjectJs()) {
        for (const row of batch) {
          yield row as QueryRow;
        }
      }
    } finally {
      this.#closeResult();
    }
  }

  abort(): void {
    this.#interrupt();
  }

  async close(): Promise<void> {
    this.#closeResult();
  }

  #closeResult(): void {
    if (this.#closed) {
      return;
    }
    this.#closed = true;
    this.#result.closeSync();
  }
}

class DuckDBQueryEngine implements QueryEngine {
  readonly name = "duckdb";
  readonly #instance: DuckDBInstance;
  readonly #connection: DuckDBConnection;
  #closed = false;

  private constructor(instance: DuckDBInstance, connection: DuckDBConnection) {
    this.#instance = instance;
    this.#connection = connection;
  }

  static async create(options: DuckDBQueryEngineOptions = {}): Promise<DuckDBQueryEngine> {
    if (
      options.threads !== undefined &&
      (!Number.isInteger(options.threads) || options.threads <= 0)
    ) {
      invalid("DuckDB threads must be a positive integer");
    }
    if (options.memoryLimit !== undefined && options.memoryLimit.trim().length === 0) {
      invalid("DuckDB memoryLimit must be a non-empty string");
    }
    if (options.tempDirectory !== undefined && options.tempDirectory.trim().length === 0) {
      invalid("DuckDB tempDirectory must be a non-empty string");
    }
    if (options.databasePath !== undefined && options.databasePath.trim().length === 0) {
      invalid("DuckDB databasePath must be a non-empty string");
    }

    const allowedDirectories = await resolveAllowedDirectories(options);
    const config: Record<string, string> = {
      threads: String(options.threads ?? 2),
      memory_limit: options.memoryLimit ?? "256MB",
      autoinstall_known_extensions: "false",
      autoload_known_extensions: "false",
    };
    if (options.tempDirectory !== undefined) {
      config.temp_directory = options.tempDirectory;
    }

    const instance = await DuckDBInstance.create(options.databasePath ?? ":memory:", config);
    let connection: DuckDBConnection | undefined;
    try {
      connection = await instance.connect();
      // Restrict the filesystem before locking it down. `enable_external_access`
      // cannot be re-enabled while the instance is running, so this is a
      // one-way confinement for the lifetime of the engine.
      await connection.run(
        `SET allowed_directories = [${allowedDirectories.map(sqlString).join(", ")}]`,
      );
      await connection.run("SET enable_external_access = false");
      return new DuckDBQueryEngine(instance, connection);
    } catch (error) {
      try {
        connection?.closeSync();
      } catch {
        // Best-effort cleanup of a partially initialized connection.
      }
      try {
        instance.closeSync();
      } catch {
        // Preserve the original error.
      }
      const detail = safeErrorDetail(error);
      throw new RakeError("RAKE_QUERY_FAILED", "Failed to lock down DuckDB filesystem access", {
        cause: error,
        ...(detail === undefined ? {} : { context: { detail } }),
      });
    }
  }

  async registerTable(table: RegisteredTable): Promise<void> {
    this.#assertOpen();
    assertTableName(table.name);
    const sql = `CREATE OR REPLACE VIEW ${quoteIdentifier(table.name)} AS SELECT * FROM ${readFunction(table)}`;
    try {
      await this.#connection.run(sql);
    } catch (error) {
      const detail = safeErrorDetail(error);
      throw new RakeError("RAKE_QUERY_FAILED", `Failed to register dataset "${table.name}"`, {
        cause: error,
        context: {
          dataset: table.name,
          format: table.format,
          ...(detail === undefined ? {} : { detail }),
        },
      });
    }
  }

  async dropTable(name: string): Promise<void> {
    if (this.#closed) {
      return;
    }
    await this.#connection.run(`DROP VIEW IF EXISTS ${quoteIdentifier(name)}`);
  }

  async query(sql: string, params: readonly QueryParam[]): Promise<EngineQueryResult> {
    this.#assertOpen();
    await this.#assertReadOnly(sql);
    const result = await this.#connection.stream(sql, [...params] as DuckDBValue[]);
    return new DuckDBEngineResult(result, () => this.abort());
  }

  async explain(sql: string, params: readonly QueryParam[]): Promise<string> {
    this.#assertOpen();
    await this.#assertReadOnly(sql);
    const reader = await this.#connection.runAndReadAll(`EXPLAIN ${sql}`, [
      ...params,
    ] as DuckDBValue[]);
    try {
      return reader
        .getRowObjectsJS()
        .map((row) => String(row.explain_value ?? ""))
        .join("\n");
    } finally {
      reader.closeSync();
    }
  }

  abort(): void {
    if (this.#closed) {
      return;
    }
    try {
      this.#connection.interrupt();
    } catch {
      // Interrupting an idle connection is not an error.
    }
  }

  async close(): Promise<void> {
    if (this.#closed) {
      return;
    }
    this.#closed = true;
    try {
      this.#connection.closeSync();
    } finally {
      this.#instance.closeSync();
    }
  }

  #assertOpen(): void {
    if (this.#closed) {
      throw new RakeError("RAKE_RUNTIME_CLOSED", "DuckDB engine is closed");
    }
  }

  /**
   * Only one read-only SELECT statement is accepted. DuckDB's `stream()` will
   * otherwise execute every statement in a multi-statement string, which would
   * let a query silently mutate the database.
   */
  async #assertReadOnly(sql: string): Promise<void> {
    try {
      const extracted = await this.#connection.extractStatements(sql);
      if (extracted.count !== 1) {
        throw new RakeError("RAKE_QUERY_INVALID", "SQL must contain exactly one statement", {
          context: { statements: extracted.count },
        });
      }
      const prepared = await extracted.prepare(0);
      try {
        if (prepared.statementType !== StatementType.SELECT) {
          throw new RakeError(
            "RAKE_QUERY_INVALID",
            "Only read-only SELECT statements are supported",
            { context: { statementType: String(prepared.statementType) } },
          );
        }
      } finally {
        prepared.destroySync();
      }
    } catch (error) {
      if (isRakeError(error)) {
        throw error;
      }
      if (error instanceof Error && /permission error/iu.test(error.message)) {
        const detail = safeErrorDetail(error);
        throw new RakeError(
          "RAKE_QUERY_FAILED",
          "DuckDB could not access a file required by this query",
          {
            cause: error,
            ...(detail === undefined ? {} : { context: { detail } }),
          },
        );
      }
      const detail = safeErrorDetail(error);
      throw new RakeError("RAKE_QUERY_INVALID", "SQL could not be parsed or planned", {
        cause: error,
        ...(detail === undefined ? {} : { context: { detail } }),
      });
    }
  }
}

/** Creates a DuckDB-backed query engine. */
export async function createDuckDBQueryEngine(
  options: DuckDBQueryEngineOptions = {},
): Promise<QueryEngine> {
  return DuckDBQueryEngine.create(options);
}
