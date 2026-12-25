/**
 * Normalized `dataset.scan` descriptors for PostgreSQL.
 *
 * The descriptor is untrusted input: identifiers are validated and quoted by
 * the connector, and predicate literals are always bound through the driver.
 * Callers never supply SQL text to this operation.
 */

import { RakeError } from "@rake/connector-sdk";
import { z } from "zod";
import type { PostgresRow } from "./operations.js";

/** Maximum columns in one scan projection. */
export const MAX_SCAN_COLUMNS = 256;
/** Maximum predicates in one scan conjunction. */
export const MAX_SCAN_PREDICATES = 32;
const MAX_SCAN_VALUE_LENGTH = 10_000;
const MAX_SCAN_ROWS = 10_000_000;

/** Comparison operators accepted by a normalized scan predicate. */
export const scanOperators = ["=", "<>", "<", "<=", ">", ">="] as const;
export type ScanOperator = (typeof scanOperators)[number];

function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

const scanIdentifierSchema = z
  .string()
  .min(1)
  .max(63)
  .refine(
    (value) => value.trim().length > 0 && !hasControlCharacter(value),
    "identifiers must be non-blank and contain no control characters",
  )
  .describe("PostgreSQL identifier (schema, relation, or column name), at most 63 characters.");

const finiteNumber = z
  .number()
  .refine((value) => Number.isFinite(value), "predicate numbers must be finite");

const scanPredicateSchema = z
  .object({
    column: scanIdentifierSchema,
    op: z.enum(scanOperators),
    value: z
      .union([z.string().max(MAX_SCAN_VALUE_LENGTH), finiteNumber, z.boolean()])
      .describe("Bound comparison value. Nulls are not supported in simple predicates."),
  })
  .strict();

export type ScanPredicate = z.output<typeof scanPredicateSchema>;

export const scanInputSchema = z
  .object({
    schema: scanIdentifierSchema.default("public").describe("Schema containing the relation."),
    table: scanIdentifierSchema.describe("Relation (table or view) to scan."),
    columns: z
      .array(scanIdentifierSchema)
      .min(1)
      .max(MAX_SCAN_COLUMNS)
      .optional()
      .describe("Ordered column projection. Omit to select every current column."),
    where: z
      .array(scanPredicateSchema)
      .max(MAX_SCAN_PREDICATES)
      .optional()
      .describe("Conjunction of simple column comparisons. Predicates are combined with AND."),
    maxRows: z
      .number()
      .int()
      .positive()
      .max(MAX_SCAN_ROWS)
      .optional()
      .describe("Per-call row cap. Cannot exceed the connector's maxRows configuration."),
  })
  .strict()
  .superRefine((value, context) => {
    if (value.columns === undefined) {
      return;
    }
    const seen = new Set<string>();
    for (const [index, column] of value.columns.entries()) {
      if (seen.has(column)) {
        context.addIssue({
          code: "custom",
          message: `duplicate projected column "${column}"`,
          path: ["columns", index],
        });
      }
      seen.add(column);
    }
  });

export type ScanInput = z.input<typeof scanInputSchema>;
export type ScanInputParsed = z.output<typeof scanInputSchema>;

const scanColumnRowSchema = z.object({ column_name: z.string().min(1).max(63) }).strict();

/** Validates one catalog row used to discover a relation's columns. */
export function parseScanColumnRow(row: PostgresRow): string {
  const result = scanColumnRowSchema.safeParse(row);
  if (!result.success) {
    throw new RakeError(
      "RAKE_OPERATION_FAILED",
      "PostgreSQL returned an unexpected row during scan column discovery",
      { context: { operation: "scan" } },
    );
  }
  return result.data.column_name;
}

/** Catalog query that discovers the current columns of one relation. */
export const SCAN_COLUMNS_SQL = `
SELECT a.attname AS column_name
FROM pg_catalog.pg_class c
JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid
WHERE n.nspname = $1
  AND c.relname = $2
  AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
  AND a.attnum > 0
  AND NOT a.attisdropped
ORDER BY a.attnum
LIMIT $3
`;

/** Quotes a validated PostgreSQL identifier. */
export function quotePostgresIdentifier(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`;
}

export interface BuiltScanQuery {
  readonly text: string;
  readonly values: readonly unknown[];
}

/**
 * Builds the native scan statement from a validated descriptor and the
 * relation's current columns. Values are bound in predicate order; the final
 * bound value is `limit + 1` so an overflowing scan is detected.
 */
export function buildScanQuery(
  input: ScanInputParsed,
  availableColumns: readonly string[],
  limit: number,
): BuiltScanQuery {
  const selected = input.columns ?? availableColumns;
  if (selected.length === 0) {
    throw new RakeError("RAKE_INVALID_INPUT", "PostgreSQL relation has no selectable columns", {
      context: { operation: "scan", relation: input.table },
    });
  }
  const available = new Set(availableColumns);
  const unknownProjection = selected.filter((column) => !available.has(column));
  if (unknownProjection.length > 0) {
    throw new RakeError("RAKE_INVALID_INPUT", "PostgreSQL scan referenced an unknown column", {
      context: {
        operation: "scan",
        relation: input.table,
        unknownColumns: unknownProjection,
      },
    });
  }
  const predicates = input.where ?? [];
  const unknownPredicate = predicates
    .map((predicate) => predicate.column)
    .filter((column) => !available.has(column));
  if (unknownPredicate.length > 0) {
    throw new RakeError("RAKE_INVALID_INPUT", "PostgreSQL scan referenced an unknown column", {
      context: {
        operation: "scan",
        relation: input.table,
        unknownColumns: [...new Set(unknownPredicate)],
      },
    });
  }

  const values: unknown[] = [];
  let text = `SELECT ${selected.map(quotePostgresIdentifier).join(", ")} FROM ${quotePostgresIdentifier(input.schema)}.${quotePostgresIdentifier(input.table)}`;
  if (predicates.length > 0) {
    const clauses = predicates.map((predicate) => {
      values.push(predicate.value);
      return `${quotePostgresIdentifier(predicate.column)} ${predicate.op} $${String(values.length)}`;
    });
    text += ` WHERE ${clauses.join(" AND ")}`;
  }
  values.push(limit + 1);
  text += ` LIMIT $${String(values.length)}`;
  return { text, values };
}
