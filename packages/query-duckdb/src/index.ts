/**
 * @rake/query-duckdb
 *
 * DuckDB engine adapter for `@rake/query`. Kept separate so the query service
 * and core runtime never depend on DuckDB.
 */

export {
  type DuckDBQueryEngineOptions,
  createDuckDBQueryEngine,
} from "./duckdb-engine.js";
