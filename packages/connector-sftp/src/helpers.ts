import type { InvokeOptions, OperationInvoker } from "@rake/connector-sdk";
import type {
  DeleteInput,
  DeleteResult,
  FileStat,
  ListInput,
  ListResult,
  ReadInput,
  StatInput,
  WriteInput,
  WriteResult,
} from "./operations.js";

/** Typed helper for the `list` operation. */
export async function listRemoteFiles(
  source: OperationInvoker,
  input: ListInput = {},
  options?: InvokeOptions,
): Promise<ListResult> {
  return (await source.execute("list", input, options)) as ListResult;
}

/** Typed helper for the `stat` operation. */
export async function statRemoteFile(
  source: OperationInvoker,
  input: StatInput,
  options?: InvokeOptions,
): Promise<FileStat> {
  return (await source.execute("stat", input, options)) as FileStat;
}

/** Typed helper for the `read` streaming operation. */
export function readRemoteFile(
  source: OperationInvoker,
  input: ReadInput,
  options?: InvokeOptions,
): AsyncIterable<Uint8Array> {
  return source.stream("read", input, options) as AsyncIterable<Uint8Array>;
}

/** Typed helper for the `write` operation. */
export async function writeRemoteFile(
  source: OperationInvoker,
  input: WriteInput,
  options?: InvokeOptions,
): Promise<WriteResult> {
  return (await source.execute("write", input, options)) as WriteResult;
}

/** Typed helper for the `delete` operation. */
export async function deleteRemotePath(
  source: OperationInvoker,
  input: DeleteInput,
  options?: InvokeOptions,
): Promise<DeleteResult> {
  return (await source.execute("delete", input, options)) as DeleteResult;
}
