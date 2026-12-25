/**
 * @rake/connector-postgres
 *
 * A pooled PostgreSQL connector. Advertises `database.query`,
 * `database.execute`, `database.transaction`, and `database.schema`. Parameter
 * values are bound through the driver; SQL text itself is trusted caller input.
 */

export {
  type PostgresConfig,
  postgresConfigSchema,
  postgresConfigValidator,
} from "./config.js";
export { createPostgresConnector, postgresConnector } from "./connector.js";
export {
  executePostgres,
  inspectPostgresSchema,
  queryPostgres,
  runPostgresTransaction,
  scanPostgres,
} from "./helpers.js";
export { postgresCapabilities, postgresManifest } from "./manifest.js";
export {
  type ExecuteInput,
  type ExecuteResult,
  executeInputSchema,
  MAX_SCHEMA_COLUMNS,
  MAX_SCHEMA_TABLES,
  MAX_TRANSACTION_STATEMENTS,
  type PostgresColumnSchema,
  type PostgresParam,
  type PostgresRelationKind,
  type PostgresRow,
  type PostgresSchemaResult,
  type PostgresTableSchema,
  parseInput,
  postgresParamSchema,
  type QueryInput,
  queryInputSchema,
  type SchemaInput,
  schemaInputSchema,
  type TransactionInput,
  transactionInputSchema,
  type TransactionIsolationLevel,
  transactionIsolationLevels,
  type TransactionResult,
  type TransactionStatementInput,
} from "./operations.js";
export {
  buildScanQuery,
  MAX_SCAN_COLUMNS,
  MAX_SCAN_PREDICATES,
  parseScanColumnRow,
  SCAN_COLUMNS_SQL,
  type ScanInput,
  scanInputSchema,
  type ScanOperator,
  scanOperators,
  type ScanPredicate,
} from "./scan.js";
export type {
  PostgresConnectOptions,
  PostgresExecuteOptions,
  PostgresQueryOptions,
  PostgresTransactionOptions,
  PostgresTransport,
  PostgresTransportFactory,
} from "./transport.js";
export { pgTransportFactory } from "./transport.js";
