/**
 * @rake/query
 *
 * Engine-agnostic query service: bounded disk staging, parameterized SQL
 * execution through a `QueryEngine`, streamed rows, and cleanup metadata.
 */

export { safeErrorDetail } from "./errors.js";
export { createQueryService } from "./service.js";
export {
  type StagedDataset,
  type StagingArea,
  type StagingOptions,
  stageDatasets,
} from "./staging.js";
export {
  DEFAULT_QUERY_LIMITS,
  type CsvOptions,
  type DatasetFormat,
  type DatasetPlan,
  type DirectScanOptions,
  type EngineQueryResult,
  type JsonOptions,
  type QueryColumn,
  type QueryDataset,
  type QueryEngine,
  type QueryEngineFactory,
  type QueryExplain,
  type QueryLimits,
  type QueryOptions,
  type QueryParam,
  type QueryPlan,
  type QueryResult,
  type QueryRow,
  type QueryService,
  type QueryServiceOptions,
  type QueryStrategy,
  type QueryValue,
  type RegisteredTable,
  type ScanDatasetDescriptor,
  type ScanOperator,
  type ScanPredicate,
} from "./types.js";
export {
  assertCsvOptions,
  assertDirectScanOptions,
  assertJsonOptions,
  assertParams,
  assertQueryDataset,
  assertQueryDatasets,
  assertQueryOptions,
  assertSql,
  assertTableName,
} from "./validation.js";
