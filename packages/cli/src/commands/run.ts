/**
 * `rake run` — invoke one connector operation on a configured source.
 *
 * Streaming operations are consumed with a hard item bound. Both paths print
 * machine-readable JSON: one value for `execute`, one line per item for
 * `stream`.
 */

import { RakeError } from "@rake/connector-sdk";
import {
  getBoolean,
  getString,
  parsePositiveInteger,
  requireString,
  type ParsedFlags,
} from "../args.js";
import { loadConfig } from "../config.js";
import { jsonInputSource, readJsonInput, type CliIo } from "../io.js";
import { toJsonText } from "../output.js";
import { registryFromFlags } from "../plugins.js";
import { createCliRuntime } from "../runtime.js";

/** Maximum streamed items `rake run --stream` will emit. */
export const MAX_STREAM_ITEMS = 1_000_000;
/** Default streamed item bound. */
export const DEFAULT_STREAM_ITEMS = 1_000;

/** Executes or streams one operation. */
export async function runOperation(
  io: CliIo,
  flags: ParsedFlags,
  signal?: AbortSignal,
): Promise<void> {
  const configPath = requireString(flags, "config");
  const sourceName = requireString(flags, "source");
  const operation = requireString(flags, "operation");
  const stream = getBoolean(flags, "stream");
  const pretty = getBoolean(flags, "pretty");
  const maxItems =
    parsePositiveInteger(getString(flags, "max-items"), "max-items", 1, MAX_STREAM_ITEMS) ??
    DEFAULT_STREAM_ITEMS;
  const timeoutMs = parsePositiveInteger(
    getString(flags, "timeout-ms"),
    "timeout-ms",
    1,
    24 * 60 * 60 * 1000,
  );

  const registry = await registryFromFlags(flags, io);
  const prepared = await loadConfig(io.cwd, configPath, registry);
  const inputSource = jsonInputSource(getString(flags, "input"), getString(flags, "input-file"));
  const input = inputSource === undefined ? undefined : await readJsonInput(io, inputSource);

  const runtime = await createCliRuntime(prepared, io);
  try {
    const invokeOptions = {
      ...(signal === undefined ? {} : { signal }),
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
    };

    if (!stream) {
      const result = await runtime.source(sourceName).execute(operation, input, invokeOptions);
      io.stdout(toJsonText(result, pretty));
      return;
    }

    let count = 0;
    for await (const item of runtime.source(sourceName).stream(operation, input, invokeOptions)) {
      count += 1;
      if (count > maxItems) {
        throw new RakeError("RAKE_LIMIT_EXCEEDED", `Stream exceeded ${String(maxItems)} items`, {
          context: { source: sourceName, operation, limit: maxItems },
        });
      }
      io.stdout(toJsonText(item));
    }
    io.stderr(`streamed ${String(count)} item(s)`);
  } finally {
    await runtime.close();
  }
}
