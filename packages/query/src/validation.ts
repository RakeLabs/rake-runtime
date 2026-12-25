import { isAbsolute } from "node:path";
import { RakeError } from "@rake/connector-sdk";
import type {
  CsvOptions,
  DatasetFormat,
  DirectScanOptions,
  JsonOptions,
  QueryDataset,
  QueryOptions,
  QueryParam,
} from "./types.js";

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;
const FORMATS: readonly DatasetFormat[] = ["csv", "json", "jsonl"];
const JSON_FORMATS: readonly NonNullable<JsonOptions["format"]>[] = [
  "auto",
  "array",
  "newline_delimited",
];
const SCAN_OPERATORS = ["=", "<>", "<", "<=", ">", ">="] as const;
const CSV_OPTION_KEYS = [
  "header",
  "delimiter",
  "quote",
  "escape",
  "nullString",
  "allVarchar",
  "sampleSize",
] as const;
const JSON_OPTION_KEYS = ["format", "maximumObjectSize"] as const;
const MAX_SCAN_COLUMNS = 256;
const MAX_SCAN_PREDICATES = 32;
const MAX_SCAN_ROWS = 10_000_000;
const MAX_SCAN_VALUE_LENGTH = 10_000;

function invalid(message: string, context: Readonly<Record<string, unknown>> = {}): never {
  throw new RakeError("RAKE_QUERY_INVALID", message, { context });
}

function isPositiveInteger(value: number): boolean {
  return Number.isInteger(value) && value > 0;
}

function assertSingleCharacter(value: unknown, field: string, dataset: string): void {
  if (typeof value !== "string" || [...value].length !== 1 || /[\r\n\0]/u.test(value)) {
    invalid(`Dataset "${dataset}" has an invalid ${field}`, {
      dataset,
      field,
    });
  }
}

function assertNoNullByte(value: unknown, field: string, dataset: string): void {
  if (typeof value !== "string") {
    invalid(`Dataset "${dataset}" ${field} must be a string`, { dataset, field });
  }
  if (value.includes("\0")) {
    invalid(`Dataset "${dataset}" ${field} must not contain a null byte`, { dataset, field });
  }
}

function assertOptionObject(
  dataset: string,
  field: string,
  value: unknown,
  allowed: readonly string[],
): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    invalid(`Dataset "${dataset}" ${field} must be an object`, { dataset, field });
  }
  const record = value as Record<string, unknown>;
  for (const property of Object.keys(record)) {
    if (!allowed.includes(property)) {
      invalid(`Dataset "${dataset}" ${field} has an unknown property "${property}"`, {
        dataset,
        field,
        property,
      });
    }
  }
  return record;
}

/** Validates a SQL table name used for a dataset. */
export function assertTableName(name: string): void {
  if (!IDENTIFIER.test(name)) {
    invalid(
      `Invalid dataset name "${name}": expected an identifier matching [A-Za-z_][A-Za-z0-9_]*`,
      { name },
    );
  }
}

/** Validates CSV parsing options for one dataset. */
export function assertCsvOptions(dataset: string, options: CsvOptions | undefined): void {
  if (options === undefined) {
    return;
  }
  const record = assertOptionObject(dataset, "csv", options, CSV_OPTION_KEYS);
  if (record.header !== undefined && typeof record.header !== "boolean") {
    invalid(`Dataset "${dataset}" csv.header must be a boolean`, { dataset });
  }
  if (record.delimiter !== undefined) {
    assertSingleCharacter(record.delimiter, "csv.delimiter", dataset);
  }
  if (record.quote !== undefined) {
    assertSingleCharacter(record.quote, "csv.quote", dataset);
  }
  if (record.escape !== undefined) {
    assertSingleCharacter(record.escape, "csv.escape", dataset);
  }
  if (record.nullString !== undefined) {
    assertNoNullByte(record.nullString, "csv.nullString", dataset);
  }
  if (record.allVarchar !== undefined && typeof record.allVarchar !== "boolean") {
    invalid(`Dataset "${dataset}" csv.allVarchar must be a boolean`, { dataset });
  }
  if (
    record.sampleSize !== undefined &&
    record.sampleSize !== -1 &&
    (typeof record.sampleSize !== "number" || !isPositiveInteger(record.sampleSize))
  ) {
    invalid(`Dataset "${dataset}" csv.sampleSize must be -1 or a positive integer`, { dataset });
  }
}

/** Validates JSON parsing options for one dataset. */
export function assertJsonOptions(dataset: string, options: JsonOptions | undefined): void {
  if (options === undefined) {
    return;
  }
  const record = assertOptionObject(dataset, "json", options, JSON_OPTION_KEYS);
  if (
    record.format !== undefined &&
    (typeof record.format !== "string" ||
      !(JSON_FORMATS as readonly string[]).includes(record.format))
  ) {
    invalid(`Dataset "${dataset}" json.format is not supported`, {
      dataset,
      format: record.format,
    });
  }
  if (
    record.maximumObjectSize !== undefined &&
    (typeof record.maximumObjectSize !== "number" || !isPositiveInteger(record.maximumObjectSize))
  ) {
    invalid(`Dataset "${dataset}" json.maximumObjectSize must be a positive integer`, { dataset });
  }
}

/** Returns true when a string contains ASCII control characters. */
function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

/** Validates a PostgreSQL-style identifier used by a scan descriptor. */
function assertScanIdentifier(value: unknown, field: string, dataset: string): void {
  if (typeof value !== "string" || value.length === 0 || value.length > 63) {
    invalid(
      `Dataset "${dataset}" ${field} must be a non-empty identifier of at most 63 characters`,
      {
        dataset,
        field,
      },
    );
  }
  if (value.trim().length === 0 || hasControlCharacter(value)) {
    invalid(`Dataset "${dataset}" ${field} must not contain control characters`, {
      dataset,
      field,
    });
  }
}

function assertScanDescriptor(dataset: QueryDataset): void {
  const scan = dataset.scan as unknown;
  if (typeof scan !== "object" || scan === null || Array.isArray(scan)) {
    invalid(`Dataset "${dataset.name}" scan must be an object`, { dataset: dataset.name });
  }
  if (dataset.path !== undefined || dataset.format !== undefined) {
    invalid(`Dataset "${dataset.name}" cannot combine scan with path or format`, {
      dataset: dataset.name,
    });
  }
  if (dataset.csv !== undefined || dataset.json !== undefined) {
    invalid(`Dataset "${dataset.name}" cannot combine scan with csv or json options`, {
      dataset: dataset.name,
    });
  }
  if (dataset.directPath !== undefined) {
    invalid(`Dataset "${dataset.name}" cannot combine scan with directPath`, {
      dataset: dataset.name,
    });
  }

  const record = scan as Record<string, unknown>;
  for (const property of Object.keys(record)) {
    if (!["schema", "table", "columns", "where", "maxRows"].includes(property)) {
      invalid(`Dataset "${dataset.name}" scan has an unknown property "${property}"`, {
        dataset: dataset.name,
        property,
      });
    }
  }
  if (record.schema !== undefined) {
    assertScanIdentifier(record.schema, "scan.schema", dataset.name);
  }
  assertScanIdentifier(record.table, "scan.table", dataset.name);

  if (record.columns !== undefined) {
    if (!Array.isArray(record.columns) || record.columns.length === 0) {
      invalid(`Dataset "${dataset.name}" scan.columns must be a non-empty array`, {
        dataset: dataset.name,
      });
    }
    if (record.columns.length > MAX_SCAN_COLUMNS) {
      invalid(
        `Dataset "${dataset.name}" scan.columns exceeds ${String(MAX_SCAN_COLUMNS)} columns`,
        {
          dataset: dataset.name,
          limit: MAX_SCAN_COLUMNS,
        },
      );
    }
    const seen = new Set<string>();
    for (const [index, column] of record.columns.entries()) {
      assertScanIdentifier(column, `scan.columns.${String(index)}`, dataset.name);
      if (seen.has(column as string)) {
        invalid(`Dataset "${dataset.name}" scan.columns contains a duplicate`, {
          dataset: dataset.name,
          column,
        });
      }
      seen.add(column as string);
    }
  }

  if (record.where !== undefined) {
    if (!Array.isArray(record.where)) {
      invalid(`Dataset "${dataset.name}" scan.where must be an array`, { dataset: dataset.name });
    }
    if (record.where.length > MAX_SCAN_PREDICATES) {
      invalid(
        `Dataset "${dataset.name}" scan.where exceeds ${String(MAX_SCAN_PREDICATES)} predicates`,
        { dataset: dataset.name, limit: MAX_SCAN_PREDICATES },
      );
    }
    for (const [index, predicate] of record.where.entries()) {
      if (typeof predicate !== "object" || predicate === null || Array.isArray(predicate)) {
        invalid(`Dataset "${dataset.name}" scan.where.${String(index)} must be an object`, {
          dataset: dataset.name,
        });
      }
      const entry = predicate as Record<string, unknown>;
      for (const property of Object.keys(entry)) {
        if (!["column", "op", "value"].includes(property)) {
          invalid(`Dataset "${dataset.name}" scan.where.${String(index)} has an unknown property`, {
            dataset: dataset.name,
            property,
          });
        }
      }
      assertScanIdentifier(entry.column, `scan.where.${String(index)}.column`, dataset.name);
      if (
        typeof entry.op !== "string" ||
        !(SCAN_OPERATORS as readonly string[]).includes(entry.op)
      ) {
        invalid(`Dataset "${dataset.name}" scan.where.${String(index)} has an invalid operator`, {
          dataset: dataset.name,
        });
      }
      const value = entry.value;
      if (typeof value === "string") {
        if (value.length > MAX_SCAN_VALUE_LENGTH || value.includes("\0")) {
          invalid(`Dataset "${dataset.name}" scan predicate value is invalid`, {
            dataset: dataset.name,
          });
        }
      } else if (typeof value === "number") {
        if (!Number.isFinite(value)) {
          invalid(`Dataset "${dataset.name}" scan predicate number must be finite`, {
            dataset: dataset.name,
          });
        }
      } else if (typeof value !== "boolean") {
        invalid(
          `Dataset "${dataset.name}" scan predicate value must be a string, number, or boolean`,
          {
            dataset: dataset.name,
          },
        );
      }
    }
  }

  if (record.maxRows !== undefined) {
    if (
      typeof record.maxRows !== "number" ||
      !isPositiveInteger(record.maxRows) ||
      record.maxRows > MAX_SCAN_ROWS
    ) {
      invalid(`Dataset "${dataset.name}" scan.maxRows must be a positive bounded integer`, {
        dataset: dataset.name,
        limit: MAX_SCAN_ROWS,
      });
    }
  }
}

/** Validates one dataset descriptor before any bytes are read. */
export function assertQueryDataset(dataset: QueryDataset): void {
  assertTableName(dataset.name);
  if (dataset.scan !== undefined) {
    assertScanDescriptor(dataset);
  } else {
    if (typeof dataset.path !== "string" || dataset.path.length === 0) {
      invalid(`Dataset "${dataset.name}" path must be a non-empty string`, {
        dataset: dataset.name,
      });
    }
    assertNoNullByte(dataset.path, "path", dataset.name);
    if (dataset.format === undefined || !FORMATS.includes(dataset.format)) {
      invalid(`Dataset "${dataset.name}" has an unsupported format`, {
        dataset: dataset.name,
        format: String(dataset.format),
      });
    }
    if (dataset.format !== "csv" && dataset.csv !== undefined) {
      invalid(`Dataset "${dataset.name}" is not CSV but defines csv options`, {
        dataset: dataset.name,
      });
    }
    if (dataset.format === "csv" && dataset.json !== undefined) {
      invalid(`Dataset "${dataset.name}" is CSV but defines json options`, {
        dataset: dataset.name,
      });
    }
    if (dataset.format !== "csv") {
      assertJsonOptions(dataset.name, dataset.json);
    }
    if (dataset.format === "csv") {
      assertCsvOptions(dataset.name, dataset.csv);
    }
    if (dataset.directPath !== undefined) {
      if (typeof dataset.directPath !== "string" || dataset.directPath.length === 0) {
        invalid(`Dataset "${dataset.name}" directPath must be a non-empty string`, {
          dataset: dataset.name,
        });
      }
      assertNoNullByte(dataset.directPath, "directPath", dataset.name);
      if (!isAbsolute(dataset.directPath)) {
        invalid(`Dataset "${dataset.name}" directPath must be an absolute path`, {
          dataset: dataset.name,
        });
      }
    }
  }
  if (dataset.maxBytes !== undefined && !isPositiveInteger(dataset.maxBytes)) {
    invalid(`Dataset "${dataset.name}" maxBytes must be a positive integer`, {
      dataset: dataset.name,
    });
  }
  if (
    typeof dataset.source !== "object" ||
    dataset.source === null ||
    typeof dataset.source.stream !== "function" ||
    typeof dataset.source.execute !== "function"
  ) {
    invalid(`Dataset "${dataset.name}" source must implement OperationInvoker`, {
      dataset: dataset.name,
    });
  }
}

/** Validates a dataset list: every descriptor is valid and names are unique. */
export function assertQueryDatasets(datasets: readonly QueryDataset[]): void {
  if (datasets.length === 0) {
    invalid("At least one dataset is required");
  }
  const seen = new Set<string>();
  for (const dataset of datasets) {
    assertQueryDataset(dataset);
    if (seen.has(dataset.name)) {
      invalid(`Duplicate dataset name "${dataset.name}"`, { name: dataset.name });
    }
    seen.add(dataset.name);
  }
}

/** Validates a direct-scan policy. */
export function assertDirectScanOptions(options: DirectScanOptions): void {
  if (!Array.isArray(options.allowedDirectories) || options.allowedDirectories.length === 0) {
    invalid("directScan.allowedDirectories must contain at least one directory");
  }
  for (const directory of options.allowedDirectories) {
    if (typeof directory !== "string" || directory.trim().length === 0) {
      invalid("directScan.allowedDirectories must not contain empty paths");
    }
    if (directory.includes("\0")) {
      invalid("directScan.allowedDirectories must not contain a null byte");
    }
    if (!isAbsolute(directory)) {
      invalid("directScan.allowedDirectories must be absolute paths");
    }
  }
}

/** Validates the SQL text. Rake does not parse or rewrite it. */
export function assertSql(sql: string): void {
  if (typeof sql !== "string" || sql.trim().length === 0) {
    invalid("SQL must be a non-empty string");
  }
  if (sql.includes("\0")) {
    invalid("SQL must not contain a null byte");
  }
}

/** Validates positional SQL parameters. */
export function assertParams(params: readonly QueryParam[]): void {
  for (const [index, value] of params.entries()) {
    if (value === null || typeof value === "string" || typeof value === "boolean") {
      if (typeof value === "string" && value.includes("\0")) {
        invalid(`Parameter ${index + 1} must not contain a null byte`);
      }
      continue;
    }
    if (typeof value === "bigint") {
      continue;
    }
    if (typeof value === "number") {
      if (!Number.isFinite(value)) {
        invalid(`Parameter ${index + 1} must be a finite number`);
      }
      continue;
    }
    invalid(`Parameter ${index + 1} has an unsupported type`);
  }
}

/** Validates per-call query options. */
export function assertQueryOptions(options: QueryOptions): void {
  if (options.maxResultRows !== undefined && !isPositiveInteger(options.maxResultRows)) {
    invalid("maxResultRows must be a positive integer");
  }
  if (options.signal !== undefined) {
    if (
      typeof options.signal !== "object" ||
      options.signal === null ||
      typeof options.signal.addEventListener !== "function"
    ) {
      invalid("signal must be an AbortSignal");
    }
  }
}
