import type { InvokeOptions, OperationInvoker } from "@rake/connector-sdk";
import type {
  ExecuteInput,
  ExecuteResult,
  PostgresRow,
  PostgresSchemaResult,
  QueryInput,
  SchemaInput,
  TransactionInput,
  TransactionResult,
} from "./operations.js";
import type { ScanInput } from "./scan.js";

/** Typed helper for the streaming `scan` operation. */
export function scanPostgres(
  source: OperationInvoker,
  input: ScanInput,
  options?: InvokeOptions,
): AsyncIterable<PostgresRow> {
  return source.stream("scan", input, options) as AsyncIterable<PostgresRow>;
}

/** Typed helper for the streaming `query` operation. */
export function queryPostgres(
  source: OperationInvoker,
  input: QueryInput,
  options?: InvokeOptions,
): AsyncIterable<PostgresRow> {
  return source.stream("query", input, options) as AsyncIterable<PostgresRow>;
}

/** Typed helper for the non-streaming `execute` operation. */
export async function executePostgres(
  source: OperationInvoker,
  input: ExecuteInput,
  options?: InvokeOptions,
): Promise<ExecuteResult> {
  return (await source.execute("execute", input, options)) as ExecuteResult;
}

/** Typed helper for the non-streaming `transaction` operation. */
export async function runPostgresTransaction(
  source: OperationInvoker,
  input: TransactionInput,
  options?: InvokeOptions,
): Promise<TransactionResult> {
  return (await source.execute("transaction", input, options)) as TransactionResult;
}

/** Typed helper for the non-streaming `schema` operation. */
export async function inspectPostgresSchema(
  source: OperationInvoker,
  input: SchemaInput = {},
  options?: InvokeOptions,
): Promise<PostgresSchemaResult> {
  return (await source.execute("schema", input, options)) as PostgresSchemaResult;
}
