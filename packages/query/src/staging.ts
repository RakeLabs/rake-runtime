import { chmod, mkdtemp, open, rm } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isRakeError, RakeError } from "@rake/connector-sdk";
import type { DatasetFormat, QueryDataset } from "./types.js";
import { assertQueryDatasets } from "./validation.js";

const EXTENSIONS: Readonly<Record<DatasetFormat, string>> = {
  csv: "csv",
  json: "json",
  jsonl: "jsonl",
};

export interface StagingOptions {
  readonly signal?: AbortSignal;
  readonly maxBytesPerDataset: number;
  readonly maxTotalStagedBytes: number;
  readonly maxStagingRecords: number;
  /** Parent directory for the per-query staging directory. Defaults to the OS temp dir. */
  readonly tempRoot?: string;
}

export interface StagedDataset {
  readonly dataset: QueryDataset;
  readonly filePath: string;
  readonly fileName: string;
  /** Local representation format; scan datasets are staged as JSON Lines. */
  readonly format: DatasetFormat;
  readonly bytes: number;
  /** Line/record count for CSV/JSONL; `undefined` for JSON arrays. */
  readonly records: number | undefined;
}

/** A per-query temporary directory containing staged dataset files. */
export interface StagingArea {
  readonly directory: string;
  readonly staged: readonly StagedDataset[];
  readonly totalBytes: number;
  /** Removes the directory. Idempotent; safe to call after a failure. */
  dispose(): Promise<void>;
}

function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

function abortedError(dataset: string, cause?: unknown): RakeError {
  return new RakeError("RAKE_ABORTED", `Staging dataset "${dataset}" was aborted`, {
    ...(cause === undefined ? {} : { cause }),
    context: { dataset },
  });
}

function limitError(
  dataset: string,
  message: string,
  context: Readonly<Record<string, unknown>>,
): RakeError {
  return new RakeError("RAKE_LIMIT_EXCEEDED", message, { context: { dataset, ...context } });
}

function asBytes(chunk: unknown, dataset: string): Uint8Array {
  if (chunk instanceof Uint8Array) {
    return chunk;
  }
  throw new RakeError(
    "RAKE_STAGING_FAILED",
    `Dataset "${dataset}" source yielded a non-binary chunk`,
    { context: { dataset, chunkType: typeof chunk } },
  );
}

async function writeAll(handle: FileHandle, buffer: Uint8Array): Promise<void> {
  let offset = 0;
  while (offset < buffer.byteLength) {
    const { bytesWritten } = await handle.write(buffer, offset, buffer.byteLength - offset);
    if (bytesWritten <= 0) {
      throw new Error("file write made no progress");
    }
    offset += bytesWritten;
  }
}

async function restrictDirectory(directory: string): Promise<void> {
  try {
    await chmod(directory, 0o700);
  } catch (error) {
    // Windows does not implement POSIX modes. Ignore the platform difference;
    // rethrow anything unexpected.
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOSYS" && code !== "EPERM" && code !== "EINVAL") {
      throw error;
    }
  }
}

interface StageOneOptions {
  readonly dataset: QueryDataset;
  readonly filePath: string;
  readonly maxBytes: number;
  readonly maxRecords: number;
  readonly signal: AbortSignal | undefined;
}

function requireFileDataset(dataset: QueryDataset): { path: string; format: DatasetFormat } {
  if (dataset.format === undefined || dataset.path === undefined) {
    throw new RakeError("RAKE_STAGING_FAILED", `Dataset "${dataset.name}" has no file descriptor`, {
      context: { dataset: dataset.name },
    });
  }
  return { path: dataset.path, format: dataset.format };
}

async function stageOne(
  options: StageOneOptions,
): Promise<{ bytes: number; records: number | undefined }> {
  const { dataset, filePath, maxBytes, maxRecords, signal } = options;
  const { path: datasetPath, format } = requireFileDataset(dataset);
  const countRecords = format === "csv" || format === "jsonl";
  let bytes = 0;
  let newlines = 0;
  let lastByte = -1;
  let handle: FileHandle | undefined;

  try {
    handle = await open(filePath, "wx", 0o600);
    const stream = dataset.source.stream(
      "read",
      { path: datasetPath },
      signal === undefined ? undefined : { signal },
    );

    for await (const chunk of stream) {
      if (isAborted(signal)) {
        throw abortedError(dataset.name);
      }
      const buffer = asBytes(chunk, dataset.name);
      bytes += buffer.byteLength;
      if (bytes > maxBytes) {
        throw limitError(
          dataset.name,
          `Dataset "${dataset.name}" exceeded its staging byte limit`,
          {
            maxBytes,
            stagedBytes: bytes,
          },
        );
      }
      if (countRecords) {
        for (const byte of buffer) {
          if (byte === 0x0a) {
            newlines += 1;
            if (newlines > maxRecords) {
              throw limitError(
                dataset.name,
                `Dataset "${dataset.name}" exceeded its staging line limit`,
                { maxStagingRecords: maxRecords, stagedRecords: newlines },
              );
            }
          }
          lastByte = byte;
        }
      }
      await writeAll(handle, buffer);
    }
  } catch (error) {
    if (isRakeError(error)) {
      throw error;
    }
    if (isAborted(signal)) {
      throw abortedError(dataset.name, error);
    }
    throw new RakeError("RAKE_STAGING_FAILED", `Failed to stage dataset "${dataset.name}"`, {
      cause: error,
      context: { dataset: dataset.name, format },
    });
  } finally {
    await handle?.close().catch(() => undefined);
  }

  const records = countRecords ? newlines + (bytes > 0 && lastByte !== 0x0a ? 1 : 0) : undefined;
  return { bytes, records };
}

function serializeScanRow(row: unknown, dataset: string): Uint8Array {
  if (typeof row !== "object" || row === null || Array.isArray(row)) {
    throw new RakeError(
      "RAKE_STAGING_FAILED",
      `Dataset "${dataset}" scan yielded a non-object row`,
      { context: { dataset, operation: "scan" } },
    );
  }
  try {
    const line = JSON.stringify(row, (_key, value: unknown) => {
      if (typeof value === "bigint") {
        return value >= BigInt(Number.MIN_SAFE_INTEGER) && value <= BigInt(Number.MAX_SAFE_INTEGER)
          ? Number(value)
          : value.toString();
      }
      if (value instanceof Date) {
        return value.toISOString();
      }
      if (value instanceof Uint8Array) {
        return Buffer.from(value).toString("base64");
      }
      return value;
    });
    if (line === undefined) {
      throw new Error("scan row serialized to undefined");
    }
    return Buffer.from(`${line}\n`, "utf8");
  } catch (error) {
    throw new RakeError(
      "RAKE_STAGING_FAILED",
      `Failed to serialize scan row for dataset "${dataset}"`,
      { cause: error, context: { dataset, operation: "scan" } },
    );
  }
}

async function stageScanOne(
  options: StageOneOptions & { readonly scan: NonNullable<QueryDataset["scan"]> },
): Promise<{ bytes: number; records: number }> {
  const { dataset, scan, filePath, maxBytes, maxRecords, signal } = options;
  let bytes = 0;
  let records = 0;
  let handle: FileHandle | undefined;
  try {
    handle = await open(filePath, "wx", 0o600);
    const stream = dataset.source.stream(
      "scan",
      scan,
      signal === undefined ? undefined : { signal },
    );
    for await (const row of stream) {
      if (isAborted(signal)) {
        throw abortedError(dataset.name);
      }
      records += 1;
      if (records > maxRecords) {
        throw limitError(
          dataset.name,
          `Dataset "${dataset.name}" exceeded its staging record limit`,
          { maxStagingRecords: maxRecords, stagedRecords: records },
        );
      }
      const buffer = serializeScanRow(row, dataset.name);
      bytes += buffer.byteLength;
      if (bytes > maxBytes) {
        throw limitError(
          dataset.name,
          `Dataset "${dataset.name}" exceeded its staging byte limit`,
          {
            maxBytes,
            stagedBytes: bytes,
          },
        );
      }
      await writeAll(handle, buffer);
    }
  } catch (error) {
    if (isRakeError(error)) {
      throw error;
    }
    if (isAborted(signal)) {
      throw abortedError(dataset.name, error);
    }
    throw new RakeError("RAKE_STAGING_FAILED", `Failed to scan dataset "${dataset.name}"`, {
      cause: error,
      context: { dataset: dataset.name, operation: "scan" },
    });
  } finally {
    await handle?.close().catch(() => undefined);
  }
  return { bytes, records };
}

/**
 * Streams every dataset into its own file under one private temporary
 * directory. Bytes are written as they arrive; no dataset is buffered in
 * memory. On any failure the whole directory is removed before the error is
 * rethrown.
 */
export async function stageDatasets(
  datasets: readonly QueryDataset[],
  options: StagingOptions,
): Promise<StagingArea> {
  assertQueryDatasets(datasets);
  if (isAborted(options.signal)) {
    throw abortedError(datasets[0]?.name ?? "unknown");
  }

  const directory = await mkdtemp(join(options.tempRoot ?? tmpdir(), "rake-query-"));
  let disposed = false;
  const dispose = async (): Promise<void> => {
    if (disposed) {
      return;
    }
    disposed = true;
    await rm(directory, { recursive: true, force: true, maxRetries: 3 });
  };

  try {
    await restrictDirectory(directory);
    const staged: StagedDataset[] = [];
    let totalBytes = 0;

    for (const [index, dataset] of datasets.entries()) {
      if (isAborted(options.signal)) {
        throw abortedError(dataset.name);
      }
      const remaining = options.maxTotalStagedBytes - totalBytes;
      if (remaining <= 0) {
        throw limitError(dataset.name, "Total staged bytes exceeded the configured limit", {
          maxTotalStagedBytes: options.maxTotalStagedBytes,
          stagedBytes: totalBytes,
        });
      }
      const datasetLimit = Math.min(
        dataset.maxBytes ?? options.maxBytesPerDataset,
        options.maxBytesPerDataset,
      );
      const maxBytes = Math.min(datasetLimit, remaining);
      const format: DatasetFormat =
        dataset.scan !== undefined ? "jsonl" : requireFileDataset(dataset).format;
      const fileName = `${index}-${dataset.name}.${EXTENSIONS[format]}`;
      const filePath = join(directory, fileName);
      const { bytes, records } =
        dataset.scan !== undefined
          ? await stageScanOne({
              dataset,
              scan: dataset.scan,
              filePath,
              maxBytes,
              maxRecords: options.maxStagingRecords,
              signal: options.signal,
            })
          : await stageOne({
              dataset,
              filePath,
              maxBytes,
              maxRecords: options.maxStagingRecords,
              signal: options.signal,
            });
      totalBytes += bytes;
      if (totalBytes > options.maxTotalStagedBytes) {
        throw limitError(dataset.name, "Total staged bytes exceeded the configured limit", {
          maxTotalStagedBytes: options.maxTotalStagedBytes,
          stagedBytes: totalBytes,
        });
      }
      staged.push({ dataset, filePath, fileName, format, bytes, records });
    }

    return { directory, staged, totalBytes, dispose };
  } catch (error) {
    await dispose().catch(() => undefined);
    throw error;
  }
}
