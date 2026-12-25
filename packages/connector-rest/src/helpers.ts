import type { InvokeOptions, OperationInvoker } from "@rake/connector-sdk";
import type { PaginateInput, RequestInput, RestResponse } from "./operations.js";

/** Typed helper for the non-streaming `request` operation. */
export async function requestRest(
  source: OperationInvoker,
  input: RequestInput,
  options?: InvokeOptions,
): Promise<RestResponse> {
  return (await source.execute("request", input, options)) as RestResponse;
}

/** Typed helper for the streaming `paginate` operation. */
export function paginateRest(
  source: OperationInvoker,
  input: PaginateInput,
  options?: InvokeOptions,
): AsyncIterable<unknown> {
  return source.stream("paginate", input, options);
}
