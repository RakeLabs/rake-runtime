/**
 * `rake query` — run parameterized SQL over staged files and connector scans.
 *
 * File datasets are declared as `table=source:path[:format]`, or in full with
 * `table=source:descriptor-file` where the JSON descriptor may set `path`,
 * `format`, `csv`, `json`, `maxBytes`, and `directPath`; the descriptor is
 * passed to `@rake/query`, which validates it before use. Direct local datasets
 * use an absolute path and are read in place by the engine, but only when the
 * caller also passes at least one explicit `--direct-root`. Scan datasets are
 * declared as `table=source:descriptor-file`; the JSON descriptor is passed
 * unchanged to `@rake/query`, which validates it before any connector call.
 * Staged files go through the connector's `read` operation, direct datasets
 * skip both the connector and staging, and scan datasets go through `scan`.
 * Rows are printed as one JSON object per line; plan information goes to stderr
 * so stdout stays pipeable.
 *
 * `--timeout-ms` arms a caller-side deadline `AbortSignal`; when it expires the
 * query is aborted cooperatively and reported as `RAKE_TIMEOUT` (the library
 * itself remains timeout-free and expects callers to pass deadline signals).
 */

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { isRakeError, RakeError } from "@rake/connector-sdk";
import {
  createQueryService,
  type CsvOptions,
  type DatasetFormat,
  type JsonOptions,
  type QueryDataset,
  type QueryParam,
  type QueryService,
  type ScanDatasetDescriptor,
} from "@rake/query";
import {
  getBoolean,
  getList,
  getString,
  parsePositiveInteger,
  requireString,
  type ParsedFlags,
} from "../args.js";
import { loadConfig } from "../config.js";
import { readTextFile, resolveInputPath, type CliIo } from "../io.js";
import { toJsonText } from "../output.js";
import { registryFromFlags } from "../plugins.js";
import { createCliRuntime } from "../runtime.js";

const FORMATS: readonly DatasetFormat[] = ["csv", "json", "jsonl"];
const FILE_DESCRIPTOR_KEYS = ["path", "format", "directPath", "csv", "json", "maxBytes"] as const;
/** Maximum accepted `rake query --timeout-ms` value. */
const MAX_QUERY_TIMEOUT_MS = 24 * 60 * 60 * 1000;

interface QueryDeadline {
  readonly signal: AbortSignal | undefined;
  /** Non-undefined once this deadline's own timer has expired. */
  readonly timeoutError: RakeError | undefined;
  dispose(): void;
}

function queryTimeoutError(timeoutMs: number): RakeError {
  return new RakeError("RAKE_TIMEOUT", `Query timed out after ${String(timeoutMs)}ms`, {
    context: { timeoutMs },
  });
}

/**
 * Combines the external cancellation signal with an optional query deadline.
 * The returned signal cancels cooperatively through the query service. The
 * timeout is tracked separately so the CLI can report `RAKE_TIMEOUT` instead of
 * a generic `RAKE_ABORTED`.
 */
function createQueryDeadline(
  timeoutMs: number | undefined,
  callerSignal: AbortSignal | undefined,
): QueryDeadline {
  if (timeoutMs === undefined) {
    return {
      signal: callerSignal,
      timeoutError: undefined,
      dispose: () => {},
    };
  }

  const controller = new AbortController();
  let timeoutFailure: RakeError | undefined;
  let timer: NodeJS.Timeout | undefined;

  const onCallerAbort = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    if (!controller.signal.aborted) {
      controller.abort(callerSignal?.reason);
    }
  };

  if (callerSignal !== undefined) {
    if (callerSignal.aborted) {
      controller.abort(callerSignal.reason);
    } else {
      callerSignal.addEventListener("abort", onCallerAbort, { once: true });
    }
  }
  if (!controller.signal.aborted) {
    timer = setTimeout(() => {
      timer = undefined;
      timeoutFailure = queryTimeoutError(timeoutMs);
      controller.abort(timeoutFailure);
    }, timeoutMs);
  }

  return {
    signal: controller.signal,
    get timeoutError() {
      return timeoutFailure;
    },
    dispose: () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      callerSignal?.removeEventListener("abort", onCallerAbort);
    },
  };
}

interface ParsedDataset {
  readonly table: string;
  readonly source: string;
  readonly path: string;
  readonly format: DatasetFormat;
}

interface ParsedDescriptorDataset {
  readonly table: string;
  readonly source: string;
  readonly descriptorPath: string;
}

interface ParsedFileDataset {
  readonly table: string;
  readonly source: string;
  readonly descriptor: Readonly<Record<string, unknown>>;
}

function parseDatasetSpec(raw: string, label: string, form: string): ParsedDataset {
  const separator = raw.indexOf("=");
  if (separator <= 0) {
    throw new RakeError("RAKE_INVALID_INPUT", `${label} "${raw}" must use the form ${form}`);
  }
  const table = raw.slice(0, separator);
  const rest = raw.slice(separator + 1);
  const colon = rest.indexOf(":");
  if (colon <= 0) {
    throw new RakeError("RAKE_INVALID_INPUT", `${label} "${raw}" must use the form ${form}`);
  }
  const source = rest.slice(0, colon);
  let datasetPath = rest.slice(colon + 1);
  let format: DatasetFormat = "csv";

  const formatSeparator = datasetPath.lastIndexOf(":");
  if (formatSeparator !== -1) {
    const suffix = datasetPath.slice(formatSeparator + 1);
    if ((FORMATS as readonly string[]).includes(suffix)) {
      format = suffix as DatasetFormat;
      datasetPath = datasetPath.slice(0, formatSeparator);
    }
  }
  if (datasetPath.length === 0) {
    throw new RakeError("RAKE_INVALID_INPUT", `${label} "${raw}" has an empty path`);
  }
  return { table, source, path: datasetPath, format };
}

function parseDataset(raw: string): ParsedDataset {
  return parseDatasetSpec(raw, "Dataset", "table=source:path[:format]");
}

function parseDirectDataset(raw: string): ParsedDataset {
  const dataset = parseDatasetSpec(raw, "Direct dataset", "table=source:absolute-file[:format]");
  if (!isAbsolute(dataset.path)) {
    throw new RakeError("RAKE_INVALID_INPUT", `Direct dataset "${raw}" path must be absolute`);
  }
  return dataset;
}

function parseDirectRoot(raw: string): string {
  if (!isAbsolute(raw)) {
    throw new RakeError("RAKE_INVALID_INPUT", `Direct root "${raw}" must be an absolute path`);
  }
  return raw;
}

function parseDescriptorDataset(raw: string, label: string): ParsedDescriptorDataset {
  const separator = raw.indexOf("=");
  if (separator <= 0) {
    throw new RakeError(
      "RAKE_INVALID_INPUT",
      `${label} "${raw}" must use the form table=source:descriptor-file`,
    );
  }
  const table = raw.slice(0, separator);
  const rest = raw.slice(separator + 1);
  const colon = rest.indexOf(":");
  if (colon <= 0 || colon === rest.length - 1) {
    throw new RakeError(
      "RAKE_INVALID_INPUT",
      `${label} "${raw}" must use the form table=source:descriptor-file`,
    );
  }
  return {
    table,
    source: rest.slice(0, colon),
    descriptorPath: rest.slice(colon + 1),
  };
}

function parseFileDescriptor(raw: unknown, table: string): Readonly<Record<string, unknown>> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new RakeError(
      "RAKE_QUERY_INVALID",
      `File dataset "${table}" descriptor must be a JSON object`,
      { context: { dataset: table } },
    );
  }
  const record = raw as Record<string, unknown>;
  for (const property of Object.keys(record)) {
    if (!(FILE_DESCRIPTOR_KEYS as readonly string[]).includes(property)) {
      throw new RakeError(
        "RAKE_QUERY_INVALID",
        `File dataset "${table}" descriptor has an unknown property "${property}"`,
        { context: { dataset: table, property } },
      );
    }
  }
  return record;
}

/** Reads one bounded JSON descriptor file. */
async function readDescriptorFile(
  io: CliIo,
  descriptorPath: string,
  readLabel: string,
  syntaxLabel: string,
): Promise<unknown> {
  const text = await readTextFile(resolveInputPath(io, descriptorPath), readLabel);
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    throw new RakeError(
      "RAKE_INVALID_INPUT",
      `${syntaxLabel} "${descriptorPath}" is not valid JSON`,
      {
        cause: error,
        context: { path: descriptorPath },
      },
    );
  }
}

function fileDatasetEntry(
  dataset: ParsedFileDataset,
  source: QueryDataset["source"],
): QueryDataset {
  const descriptor = dataset.descriptor;
  return {
    name: dataset.table,
    source,
    sourceName: dataset.source,
    // Field types and cross-field rules are validated by @rake/query.
    path: descriptor.path as string,
    format: (descriptor.format === undefined ? "csv" : descriptor.format) as DatasetFormat,
    ...(Object.hasOwn(descriptor, "directPath")
      ? { directPath: descriptor.directPath as string }
      : {}),
    ...(Object.hasOwn(descriptor, "csv") ? { csv: descriptor.csv as CsvOptions } : {}),
    ...(Object.hasOwn(descriptor, "json") ? { json: descriptor.json as JsonOptions } : {}),
    ...(Object.hasOwn(descriptor, "maxBytes") ? { maxBytes: descriptor.maxBytes as number } : {}),
  };
}

/** Parses a parameter as JSON when valid, otherwise as a raw string. */
function parseParam(raw: string): QueryParam {
  try {
    const value = JSON.parse(raw) as unknown;
    if (
      value === null ||
      typeof value === "boolean" ||
      typeof value === "number" ||
      typeof value === "string"
    ) {
      return value;
    }
  } catch {
    // Not JSON: treat the raw text as a string parameter.
  }
  return raw;
}

/** Runs one query and streams result rows. */
export async function runQuery(io: CliIo, flags: ParsedFlags, signal?: AbortSignal): Promise<void> {
  const configPath = requireString(flags, "config");
  const rawDatasets = getList(flags, "dataset");
  const rawFileDatasets = getList(flags, "file-dataset");
  const rawScanDatasets = getList(flags, "scan-dataset");
  const rawDirectDatasets = getList(flags, "direct-dataset");
  const rawDirectRoots = getList(flags, "direct-root");
  if (
    rawDatasets.length === 0 &&
    rawFileDatasets.length === 0 &&
    rawScanDatasets.length === 0 &&
    rawDirectDatasets.length === 0
  ) {
    throw new RakeError(
      "RAKE_INVALID_INPUT",
      "At least one --dataset, --file-dataset, --scan-dataset, or --direct-dataset is required",
    );
  }
  const datasets = rawDatasets.map(parseDataset);
  const scanDatasets = rawScanDatasets.map((raw) => parseDescriptorDataset(raw, "Scan dataset"));
  const directDatasets = rawDirectDatasets.map(parseDirectDataset);
  const fileSpecs = rawFileDatasets.map((raw) => parseDescriptorDataset(raw, "File dataset"));

  const sqlOption = getString(flags, "sql");
  const sqlFile = getString(flags, "sql-file");
  if (sqlOption !== undefined && sqlFile !== undefined) {
    throw new RakeError("RAKE_INVALID_INPUT", "Use either --sql or --sql-file, not both");
  }
  if (sqlOption === undefined && sqlFile === undefined) {
    throw new RakeError("RAKE_INVALID_INPUT", "One of --sql or --sql-file is required");
  }
  const sql =
    sqlOption ?? (await readTextFile(resolveInputPath(io, sqlFile as string), "SQL file"));
  const [scanDescriptors, fileDatasets] = await Promise.all([
    Promise.all(
      scanDatasets.map(async (dataset) => ({
        dataset,
        descriptor: await readDescriptorFile(
          io,
          dataset.descriptorPath,
          "Scan descriptor file",
          "Scan descriptor",
        ),
      })),
    ),
    Promise.all(
      fileSpecs.map(async (spec) => ({
        table: spec.table,
        source: spec.source,
        descriptor: parseFileDescriptor(
          await readDescriptorFile(
            io,
            spec.descriptorPath,
            "File dataset descriptor",
            "File dataset descriptor",
          ),
          spec.table,
        ),
      })),
    ),
  ]);
  const hasDirectDatasets =
    directDatasets.length > 0 ||
    fileDatasets.some((dataset) => Object.hasOwn(dataset.descriptor, "directPath"));
  if (hasDirectDatasets && rawDirectRoots.length === 0) {
    throw new RakeError("RAKE_INVALID_INPUT", "Direct datasets require at least one --direct-root");
  }
  if (!hasDirectDatasets && rawDirectRoots.length > 0) {
    throw new RakeError(
      "RAKE_INVALID_INPUT",
      "--direct-root requires at least one --direct-dataset or --file-dataset with directPath",
    );
  }
  const directRoots = rawDirectRoots.map(parseDirectRoot);
  const params = getList(flags, "param").map(parseParam);
  const explain = getBoolean(flags, "explain");
  const maxRows = parsePositiveInteger(getString(flags, "max-rows"), "max-rows", 1, 1_000_000);
  const timeoutMs = parsePositiveInteger(
    getString(flags, "timeout-ms"),
    "timeout-ms",
    1,
    MAX_QUERY_TIMEOUT_MS,
  );
  const deadline = createQueryDeadline(timeoutMs, signal);
  let runtime: Awaited<ReturnType<typeof createCliRuntime>> | undefined;
  let queryRoot: string | undefined;
  let service: QueryService | undefined;

  try {
    const registry = await registryFromFlags(flags, io);
    if (deadline.timeoutError !== undefined) {
      throw deadline.timeoutError;
    }
    const prepared = await loadConfig(io.cwd, configPath, registry);
    if (deadline.timeoutError !== undefined) {
      throw deadline.timeoutError;
    }
    const activeRuntime = await createCliRuntime(prepared, io);
    runtime = activeRuntime;
    if (deadline.timeoutError !== undefined) {
      throw deadline.timeoutError;
    }

    queryRoot = await mkdtemp(join(tmpdir(), "rake-query-"));
    const root = queryRoot;
    const { createDuckDBQueryEngine } = await import("@rake/query-duckdb");
    if (deadline.timeoutError !== undefined) {
      throw deadline.timeoutError;
    }
    service = createQueryService({
      engine: () =>
        createDuckDBQueryEngine({
          allowedDirectories: [root, ...directRoots],
          tempDirectory: join(root, "duckdb-tmp"),
        }),
      tempRoot: root,
      ...(directRoots.length === 0 ? {} : { directScan: { allowedDirectories: directRoots } }),
    });

    const resolved: QueryDataset[] = [
      ...datasets.map((dataset) => ({
        name: dataset.table,
        source: activeRuntime.source(dataset.source),
        sourceName: dataset.source,
        path: dataset.path,
        format: dataset.format,
      })),
      ...directDatasets.map((dataset) => ({
        name: dataset.table,
        source: activeRuntime.source(dataset.source),
        sourceName: dataset.source,
        path: dataset.path,
        directPath: dataset.path,
        format: dataset.format,
      })),
      ...fileDatasets.map((dataset) =>
        fileDatasetEntry(dataset, activeRuntime.source(dataset.source)),
      ),
      ...scanDescriptors.map(({ dataset, descriptor }) => ({
        name: dataset.table,
        source: activeRuntime.source(dataset.source),
        sourceName: dataset.source,
        // Strict shape validation happens in @rake/query before any connector call.
        scan: descriptor as ScanDatasetDescriptor,
      })),
    ];
    const options = {
      ...(deadline.signal === undefined ? {} : { signal: deadline.signal }),
      ...(maxRows === undefined ? {} : { maxResultRows: maxRows }),
    };

    if (explain) {
      const explanation = await service.explain(resolved, sql, params, options);
      io.stdout(explanation.enginePlan);
      io.stderr(
        `engine=${explanation.plan.engine} strategy=${explanation.plan.strategy} datasets=${String(
          explanation.plan.datasets.length,
        )}`,
      );
      return;
    }

    const result = await service.query(resolved, sql, params, options);
    try {
      io.stderr(
        `columns=${result.columns.map((column) => column.name).join(",")} strategy=${result.plan.strategy}`,
      );
      let count = 0;
      for await (const row of result.rows) {
        count += 1;
        io.stdout(toJsonText(row));
      }
      io.stderr(`rows ${String(count)}`);
    } finally {
      await result.close();
    }
  } catch (error) {
    const timeoutError = deadline.timeoutError;
    if (timeoutError !== undefined && (!isRakeError(error) || error.code === "RAKE_ABORTED")) {
      throw timeoutError;
    }
    throw error;
  } finally {
    deadline.dispose();
    try {
      if (service !== undefined) {
        await service.close();
      }
    } finally {
      try {
        if (runtime !== undefined) {
          await runtime.close();
        }
      } finally {
        if (queryRoot !== undefined) {
          await rm(queryRoot, { recursive: true, force: true });
        }
      }
    }
  }
}
