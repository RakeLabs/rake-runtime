import { realpath, stat } from "node:fs/promises";
import { basename, isAbsolute, relative, resolve, sep } from "node:path";
import { RakeError } from "@rake/connector-sdk";
import type { DirectScanOptions, QueryDataset } from "./types.js";

/** A dataset that will be read in place by the engine. */
export interface ResolvedDirectDataset {
  readonly dataset: QueryDataset;
  /** Canonical absolute path handed to the engine. */
  readonly filePath: string;
  /** Basename used in plan metadata; never an absolute path. */
  readonly fileName: string;
  readonly bytes: number;
}

function invalid(message: string, context: Readonly<Record<string, unknown>>): never {
  throw new RakeError("RAKE_QUERY_INVALID", message, { context });
}

function aborted(dataset: string, cause?: unknown): RakeError {
  return new RakeError("RAKE_ABORTED", `Direct scan of "${dataset}" was aborted`, {
    ...(cause === undefined ? {} : { cause }),
    context: { dataset },
  });
}

/** True when `target` is strictly inside `directory`. */
function isWithin(directory: string, target: string): boolean {
  const rel = relative(directory, target);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

async function resolveAllowedDirectories(
  options: DirectScanOptions,
  dataset: string,
): Promise<readonly string[]> {
  const directories: string[] = [];
  for (const configured of options.allowedDirectories) {
    try {
      directories.push(await realpath(configured));
    } catch (error) {
      throw invalid(
        `directScan.allowedDirectories contains an unreadable directory: ${configured}`,
        { dataset, directory: configured, cause: String(error) },
      );
    }
  }
  return directories;
}

/**
 * Resolves opted-in direct scans, enforcing absolute paths, regular files,
 * realpath containment, and the per-dataset byte limit. Returns a map keyed by
 * dataset name; datasets without `directPath` are absent.
 */
export async function resolveDirectDatasets(
  datasets: readonly QueryDataset[],
  options: DirectScanOptions | undefined,
  maxBytesPerDataset: number,
  signal: AbortSignal,
): Promise<ReadonlyMap<string, ResolvedDirectDataset>> {
  const requested = datasets.filter((dataset) => dataset.directPath !== undefined);
  if (requested.length === 0) {
    return new Map();
  }
  if (options === undefined) {
    invalid("QueryDataset.directPath requires QueryServiceOptions.directScan", {
      dataset: requested[0]?.name ?? "unknown",
    });
  }

  const directories = await resolveAllowedDirectories(options, requested[0]?.name ?? "unknown");

  const resolved = new Map<string, ResolvedDirectDataset>();
  for (const dataset of requested) {
    if (signal.aborted) {
      throw aborted(dataset.name);
    }
    const requestedPath = dataset.directPath;
    if (requestedPath === undefined) {
      continue;
    }

    const target = resolve(requestedPath);
    let realTarget: string;
    let info: Awaited<ReturnType<typeof stat>>;
    try {
      realTarget = await realpath(target);
      info = await stat(realTarget);
    } catch (error) {
      throw invalid(`Dataset "${dataset.name}" directPath is not readable`, {
        dataset: dataset.name,
        cause: String(error),
      });
    }
    if (signal.aborted) {
      throw aborted(dataset.name, new Error("aborted after stat"));
    }
    if (!info.isFile()) {
      invalid(`Dataset "${dataset.name}" directPath must be a regular file`, {
        dataset: dataset.name,
      });
    }
    if (!directories.some((directory) => isWithin(directory, realTarget))) {
      invalid(`Dataset "${dataset.name}" directPath is outside directScan.allowedDirectories`, {
        dataset: dataset.name,
      });
    }
    const maxBytes = Math.min(dataset.maxBytes ?? maxBytesPerDataset, maxBytesPerDataset);
    if (info.size > maxBytes) {
      throw new RakeError(
        "RAKE_LIMIT_EXCEEDED",
        `Dataset "${dataset.name}" directPath exceeds its byte limit`,
        {
          context: {
            dataset: dataset.name,
            directBytes: info.size,
            maxBytes,
          },
        },
      );
    }

    resolved.set(dataset.name, {
      dataset,
      filePath: realTarget,
      fileName: basename(realTarget),
      bytes: info.size,
    });
  }

  return resolved;
}
