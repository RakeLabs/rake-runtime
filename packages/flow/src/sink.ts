import { isRakeError, RakeError } from "@rake/connector-sdk";
import type { FlowOptions, FlowSink } from "./types.js";

function aborted(): RakeError {
  return new RakeError("RAKE_ABORTED", "Flow sink was aborted", {
    context: { operation: "sink" },
  });
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) {
    throw aborted();
  }
}

function wrapSinkError(error: unknown, phase: "write" | "close"): RakeError {
  if (isRakeError(error)) {
    return error;
  }
  return new RakeError("RAKE_OPERATION_FAILED", `Flow sink ${phase} failed`, {
    cause: error,
    context: { operation: "sink", phase },
  });
}

/**
 * Consumes a flow into a sink and returns the number of written items.
 *
 * `sink.close()` is called exactly once on success, callback failure, or
 * cancellation. A close failure on the success path is reported; on the failure
 * path the original error wins so the cause is not lost.
 */
export async function writeToSink<T>(
  source: AsyncIterable<T>,
  sink: FlowSink<T>,
  options: FlowOptions = {},
): Promise<number> {
  let written = 0;
  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) {
      return;
    }
    closed = true;
    await sink.close?.();
  };

  let phase: "write" | "close" = "write";
  try {
    const iterator = source[Symbol.asyncIterator]();
    let done = false;
    try {
      while (true) {
        throwIfAborted(options.signal);
        const next = await iterator.next();
        if (next.done === true) {
          done = true;
          break;
        }
        throwIfAborted(options.signal);
        await sink.write(next.value);
        written += 1;
      }
    } finally {
      if (!done) {
        await iterator.return?.();
      }
    }
    throwIfAborted(options.signal);
    phase = "close";
    await close();
    return written;
  } catch (error) {
    try {
      await close();
    } catch {
      // Keep the original failure; cleanup errors must not mask it.
    }
    throw wrapSinkError(error, phase);
  }
}
