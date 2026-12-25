import { RakeError } from "@rake/connector-sdk";
import { z } from "zod";

const MAX_SQL_LENGTH = 100_000;

/** Values accepted as bound PostgreSQL query parameters. */
export type PostgresParam = null | boolean | number | bigint | string | Date | Uint8Array;

const finiteNumber = z
  .number()
  .refine((value) => Number.isFinite(value), "parameter numbers must be finite");

export const postgresParamSchema = z.union([
  z.null(),
  z.boolean(),
  finiteNumber,
  z.bigint(),
  z.string(),
  z.date(),
  z.instanceof(Uint8Array),
]);

const sqlSchema = z
  .string()
  .min(1)
  .max(MAX_SQL_LENGTH)
  .refine((value) => value.trim().length > 0, "SQL must not be blank")
  .describe("SQL text with $1-style placeholders; values are always bound separately.");

const paramsSchema = z
  .array(postgresParamSchema)
  .max(10_000)
  .default([])
  .describe("Values bound to $1, $2, ... placeholders, in order.");

export const queryInputSchema = z
  .object({
    sql: sqlSchema,
    params: paramsSchema,
    maxRows: z
      .number()
      .int()
      .positive()
      .max(10_000_000)
      .optional()
      .describe("Per-call row cap. Cannot exceed the connector's maxRows configuration."),
  })
  .strict();

export type QueryInput = z.input<typeof queryInputSchema>;
export type QueryInputParsed = z.output<typeof queryInputSchema>;

export const executeInputSchema = z
  .object({
    sql: sqlSchema,
    params: paramsSchema,
  })
  .strict();

export type ExecuteInput = z.input<typeof executeInputSchema>;
export type ExecuteInputParsed = z.output<typeof executeInputSchema>;

/** Maximum statements accepted in one transaction call. */
export const MAX_TRANSACTION_STATEMENTS = 100;

const transactionStatementSchema = z
  .object({
    sql: sqlSchema,
    params: paramsSchema,
  })
  .strict();

export const transactionIsolationLevels = [
  "read committed",
  "repeatable read",
  "serializable",
] as const;

export type TransactionIsolationLevel = (typeof transactionIsolationLevels)[number];

export const transactionInputSchema = z
  .object({
    statements: z
      .array(transactionStatementSchema)
      .min(1)
      .max(MAX_TRANSACTION_STATEMENTS)
      .describe("Statements executed in order inside one transaction."),
    isolationLevel: z
      .enum(transactionIsolationLevels)
      .optional()
      .describe("PostgreSQL transaction isolation level."),
    readOnly: z
      .boolean()
      .default(false)
      .describe("Request a read-only transaction when the server supports it."),
  })
  .strict();

export type TransactionInput = z.input<typeof transactionInputSchema>;
export type TransactionInputParsed = z.output<typeof transactionInputSchema>;

export interface TransactionStatementInput {
  readonly sql: string;
  readonly params: readonly PostgresParam[];
}

/** One row keyed by column name. */
export type PostgresRow = Readonly<Record<string, unknown>>;

/** Result of a non-streaming `execute` operation. */
export interface ExecuteResult {
  /** Command tag reported by PostgreSQL, e.g. `INSERT` or `UPDATE`. */
  readonly command: string;
  /** Number of rows affected or returned. */
  readonly rowCount: number;
}

/** Result of a `transaction` operation. */
export interface TransactionResult {
  /** Per-statement command tag and row count, in submission order. */
  readonly statements: readonly ExecuteResult[];
}

const identifierSchema = z
  .string()
  .min(1)
  .max(63)
  .describe("PostgreSQL identifier (schema or relation name), at most 63 characters.");

/** Maximum columns returned by one `schema` call. */
export const MAX_SCHEMA_COLUMNS = 10_000;

/** Maximum relations returned by one `schema` call. */
export const MAX_SCHEMA_TABLES = 1_000;

export const schemaInputSchema = z
  .object({
    schema: identifierSchema
      .default("public")
      .describe("Schema to inspect. Defaults to public; system schemas are not excluded."),
    table: identifierSchema.optional().describe("Optional relation name to inspect."),
  })
  .strict();

export type SchemaInput = z.input<typeof schemaInputSchema>;
export type SchemaInputParsed = z.output<typeof schemaInputSchema>;

/** Relation kinds reported by PostgreSQL schema introspection. */
export type PostgresRelationKind =
  | "table"
  | "partitioned table"
  | "view"
  | "materialized view"
  | "foreign table";

/** One column reported by `schema`. */
export interface PostgresColumnSchema {
  readonly name: string;
  readonly dataType: string;
  readonly nullable: boolean;
  readonly ordinalPosition: number;
  readonly default: string | undefined;
}

/** One relation reported by `schema`. */
export interface PostgresTableSchema {
  readonly schema: string;
  readonly name: string;
  readonly kind: PostgresRelationKind;
  readonly columns: readonly PostgresColumnSchema[];
}

/** Result of a `schema` operation. */
export interface PostgresSchemaResult {
  readonly schema: string;
  readonly tables: readonly PostgresTableSchema[];
}

const schemaRowSchema = z
  .object({
    schema_name: z.string(),
    table_name: z.string(),
    relation_kind: z.enum(["r", "p", "v", "m", "f"]),
    column_name: z.string(),
    data_type: z.string(),
    is_nullable: z.boolean(),
    ordinal_position: z.number().int().positive(),
    column_default: z.string().nullable(),
  })
  .strict();

/** One validated pg_catalog row used to build a schema result. */
export type SchemaQueryRow = z.output<typeof schemaRowSchema>;

/** Validates a driver row, reporting malformed data as an operation failure. */
export function parseSchemaRow(row: PostgresRow): SchemaQueryRow {
  const result = schemaRowSchema.safeParse(row);
  if (!result.success) {
    throw new RakeError(
      "RAKE_OPERATION_FAILED",
      "PostgreSQL returned an unexpected row during schema introspection",
      { context: { operation: "schema" } },
    );
  }
  return result.data;
}

/** Parses operation input, converting schema failures into `RakeError`. */
export function parseInput<S extends z.ZodType>(
  schema: S,
  input: unknown,
  operation: string,
): z.output<S> {
  const result = schema.safeParse(input);
  if (!result.success) {
    throw new RakeError(
      "RAKE_INVALID_INPUT",
      `Invalid input for PostgreSQL operation "${operation}"`,
      {
        context: {
          operation,
          issues: result.error.issues.map((issue) => ({
            path: issue.path.join("."),
            message: issue.message,
          })),
        },
      },
    );
  }
  return result.data;
}
