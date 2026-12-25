/**
 * Public query contracts.
 *
 * The query service is engine-agnostic: it stages connector data to bounded
 * local files, asks a `QueryEngine` adapter to register them as tables, and
 * streams result rows back to the caller. DuckDB lives in a separate package.
 */

import type { Logger, OperationInvoker } from "@rake/connector-sdk";

/** File formats the first query vertical slice supports. */
export type DatasetFormat = "csv" | "json" | "jsonl";

/** CSV parsing options forwarded to the engine adapter. */
export interface CsvOptions {
  /** Whether the first line contains column names. Default: `true`. */
  readonly header?: boolean;
  /** Single-character field delimiter. Default: `,`. */
  readonly delimiter?: string;
  /** Single-character quote character. Default: `"`. */
  readonly quote?: string;
  /** Single-character escape character. Default: `"`. */
  readonly escape?: string;
  /** String that represents SQL NULL. Default: empty string. */
  readonly nullString?: string;
  /** Treat every CSV column as VARCHAR instead of inferring types. */
  readonly allVarchar?: boolean;
  /** Rows sampled for type inference; `-1` scans the whole file. */
  readonly sampleSize?: number;
}

/** JSON parsing options forwarded to the engine adapter. */
export interface JsonOptions {
  /**
   * Input shape. `auto` lets the engine decide; `array` expects a top-level
   * JSON array; `newline_delimited` expects one JSON object per line.
   */
  readonly format?: "auto" | "array" | "newline_delimited";
  /** Maximum size in bytes of a single JSON object. */
  readonly maximumObjectSize?: number;
}

/** Comparison operators accepted in a normalized scan predicate. */
export type ScanOperator = "=" | "<>" | "<" | "<=" | ">" | ">=";

/** One simple column comparison in a scan predicate conjunction. */
export interface ScanPredicate {
  readonly column: string;
  readonly op: ScanOperator;
  readonly value: string | number | boolean;
}

/**
 * Normalized descriptor for a connector `scan` operation.
 *
 * The query service passes this descriptor to `source.stream("scan", ...)`
 * without deriving it from SQL and without sending SQL text to the connector.
 * The connector validates identifiers and binds predicate values itself.
 */
export interface ScanDatasetDescriptor {
  readonly schema?: string;
  readonly table: string;
  readonly columns?: readonly string[];
  readonly where?: readonly ScanPredicate[];
  readonly maxRows?: number;
}

/**
 * A dataset exposed as a SQL table.
 *
 * File datasets use `source` (an `OperationInvoker` implementing `read`),
 * `path`, and `format`. Scan datasets use `source` (implementing `scan`) and a
 * normalized `scan` descriptor; the connector's scan output is staged as JSON
 * Lines for the local engine and reported with the `pushdown` strategy.
 */
export interface QueryDataset {
  /** SQL table name. Must match `[A-Za-z_][A-Za-z0-9_]*` and be unique. */
  readonly name: string;
  readonly source: OperationInvoker;
  /** Source name used only for diagnostics. */
  readonly sourceName?: string;
  /** File path within the source as accepted by `read` (file datasets). */
  readonly path?: string;
  /**
   * Optional absolute local path to read in place instead of staging through
   * `source.read`. Requires `QueryServiceOptions.directScan`, and the resolved
   * file must stay inside one of its allowed directories. The caller must ensure
   * this file is the same dataset the source's `read` would return; Rake cannot
   * verify connector-specific semantics.
   */
  readonly directPath?: string;
  /** File format (file datasets). */
  readonly format?: DatasetFormat;
  readonly csv?: CsvOptions;
  readonly json?: JsonOptions;
  /**
   * Per-dataset byte limit override. Values above the service's
   * `maxBytesPerDataset` are clamped to that limit and never raise it.
   */
  readonly maxBytes?: number;
  /**
   * Normalized connector scan descriptor (scan datasets). Mutually exclusive
   * with `path`, `format`, `csv`, `json`, and `directPath`.
   */
  readonly scan?: ScanDatasetDescriptor;
}

/** A value that can be bound to a SQL parameter. */
export type QueryParam = null | boolean | number | bigint | string;

/** A scalar or nested value returned in a result row. */
export type QueryValue =
  | null
  | boolean
  | number
  | bigint
  | string
  | Date
  | Uint8Array
  | readonly QueryValue[]
  | { readonly [key: string]: QueryValue };

/** One result row keyed by column name. */
export type QueryRow = Readonly<Record<string, QueryValue>>;

export interface QueryColumn {
  readonly name: string;
  /** Engine-reported SQL type, for diagnostics. */
  readonly type: string;
}

/** Hard bounds applied by the query service. */
export interface QueryLimits {
  /** Maximum bytes staged for one dataset. Default: 256 MiB. */
  readonly maxBytesPerDataset?: number;
  /** Maximum bytes staged across all datasets in one query. Default: 512 MiB. */
  readonly maxTotalStagedBytes?: number;
  /**
   * Maximum line count while staging CSV/JSONL input. This is a line count, not
   * a parsed record count, and includes the CSV header. Default: 5,000,000.
   */
  readonly maxStagingRecords?: number;
  /** Maximum rows returned by one query. Default: 1,000,000. */
  readonly maxResultRows?: number;
}

/** Options for a single query or explain call. */
export interface QueryOptions {
  /** Cancels staging and interrupts the in-flight engine query. */
  readonly signal?: AbortSignal;
  /** Overrides `QueryLimits.maxResultRows` for this call. */
  readonly maxResultRows?: number;
}

/** How a dataset reached the engine. */
export type QueryStrategy = "staged-scan" | "direct-scan" | "pushdown" | "unsupported";

/** Policy that enables in-place local scans. */
export interface DirectScanOptions {
  /**
   * Absolute directories from which direct scans may read. Resolved through
   * `realpath`, so a symlinked file cannot escape its directory.
   */
  readonly allowedDirectories: readonly string[];
}

/** What actually happened to one dataset. */
export interface DatasetPlan {
  readonly name: string;
  readonly source: string;
  readonly path: string;
  readonly format: DatasetFormat;
  readonly strategy: QueryStrategy;
  readonly stagedBytes: number;
  /** File size in bytes for a direct scan; `undefined` otherwise. */
  readonly directBytes?: number;
  /** Line count for CSV/JSONL, including the header; `undefined` for JSON arrays. */
  readonly stagedRecords: number | undefined;
  /** Staged file name, or a basename for a direct scan. Never an absolute path. */
  readonly file: string;
}

/** Rake-level execution metadata returned with every result. */
export interface QueryPlan {
  readonly engine: string;
  readonly strategy: QueryStrategy;
  readonly datasets: readonly DatasetPlan[];
  readonly parameterCount: number;
  readonly limits: {
    readonly maxResultRows: number | undefined;
  };
  readonly notes: readonly string[];
}

/** Explanation returned by `QueryService.explain`. */
export interface QueryExplain {
  readonly plan: QueryPlan;
  /** Engine-native plan text. Contains no credentials. */
  readonly enginePlan: string;
}

/** A running query. Rows stream lazily; cleanup runs when iteration ends. */
export interface QueryResult {
  readonly columns: readonly QueryColumn[];
  readonly plan: QueryPlan;
  readonly rows: AsyncIterable<QueryRow>;
  /** Stops reading, releases engine resources, and removes staged files. */
  close(): Promise<void>;
}

/** A table backed by a local staged file. */
export interface RegisteredTable {
  readonly name: string;
  readonly filePath: string;
  readonly format: DatasetFormat;
  readonly csv?: CsvOptions;
  readonly json?: JsonOptions;
}

/** A running engine query. */
export interface EngineQueryResult {
  readonly columns: readonly QueryColumn[];
  readonly rows: AsyncIterable<QueryRow>;
  /** Interrupts the engine-side query. Safe to call more than once. */
  abort(): void;
  /** Releases the engine result. Idempotent. */
  close(): Promise<void>;
}

/**
 * Adapter contract. Implementations must stream rows lazily, close results on
 * every exit path, and never require the whole result set in memory.
 */
export interface QueryEngine {
  /** Engine identifier used in plan metadata, e.g. `duckdb`. */
  readonly name: string;
  /** Registers a staged local file as a table or view. */
  registerTable(table: RegisteredTable): Promise<void>;
  /** Drops a table registered by `registerTable`. */
  dropTable(name: string): Promise<void>;
  /** Executes one parameterized read query. */
  query(sql: string, params: readonly QueryParam[]): Promise<EngineQueryResult>;
  /** Returns the engine-native plan for a parameterized query. */
  explain(sql: string, params: readonly QueryParam[]): Promise<string>;
  /** Interrupts any in-flight engine work. Safe to call when idle. */
  abort(): void;
  /** Releases the engine. Idempotent. */
  close(): Promise<void>;
}

export type QueryEngineFactory = () => QueryEngine | Promise<QueryEngine>;

export interface QueryServiceOptions {
  /** Builds the engine lazily on first use. */
  readonly engine: QueryEngineFactory;
  readonly limits?: QueryLimits;
  /**
   * Directory in which per-query staging directories are created. When using
   * the DuckDB adapter, include this directory in its `allowedDirectories`.
   */
  readonly tempRoot?: string;
  /**
   * Enables `QueryDataset.directPath` scans inside these directories. When
   * omitted, every dataset is staged. The DuckDB adapter must also allow the
   * same directories.
   */
  readonly directScan?: DirectScanOptions;
  /** Redaction-aware logger used for cleanup diagnostics. */
  readonly logger?: Logger;
}

/** The engine-agnostic query service. */
export interface QueryService {
  readonly engine: string;
  query(
    datasets: readonly QueryDataset[],
    sql: string,
    params?: readonly QueryParam[],
    options?: QueryOptions,
  ): Promise<QueryResult>;
  explain(
    datasets: readonly QueryDataset[],
    sql: string,
    params?: readonly QueryParam[],
    options?: QueryOptions,
  ): Promise<QueryExplain>;
  /** Aborts in-flight queries, removes staging, and closes the engine. */
  close(): Promise<void>;
}

/** Defaults applied when `QueryServiceOptions.limits` omits a bound. */
export const DEFAULT_QUERY_LIMITS = {
  maxBytesPerDataset: 256 * 1024 * 1024,
  maxTotalStagedBytes: 512 * 1024 * 1024,
  maxStagingRecords: 5_000_000,
  maxResultRows: 1_000_000,
} as const;
