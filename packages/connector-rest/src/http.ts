/**
 * HTTP boundary for the REST connector.
 *
 * The connector depends on this small interface instead of `fetch` so redirect,
 * authentication, timeout, and body-limit behaviour can be tested without a
 * network. `fetchHttpClient` is the production implementation.
 */

export interface RestHttpBody extends AsyncIterable<Uint8Array> {
  /** Releases the underlying stream without reading it to the end. */
  cancel?(): Promise<void>;
}

export interface RestHttpRequest {
  readonly url: string;
  readonly method: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: Uint8Array;
  readonly signal: AbortSignal;
}

export interface RestHttpResponse {
  readonly status: number;
  readonly statusText: string;
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: RestHttpBody | null;
}

export type RestHttpClient = (request: RestHttpRequest) => Promise<RestHttpResponse>;

/**
 * `fetch`-backed client. Redirects are always requested manually; the connector
 * validates every `Location` before following it, so the HTTP stack never
 * silently leaves the configured origin.
 */
export const fetchHttpClient: RestHttpClient = async (request) => {
  const init: RequestInit = {
    method: request.method,
    headers: request.headers,
    signal: request.signal,
    redirect: "manual",
    ...(request.body === undefined ? {} : { body: request.body }),
  };
  const response = await fetch(request.url, init);
  const headers: Record<string, string> = {};
  response.headers.forEach((value, key) => {
    headers[key.toLowerCase()] = value;
  });
  const body = response.body as unknown as RestHttpBody | null;
  return {
    status: response.status,
    statusText: response.statusText,
    url: request.url,
    headers,
    body,
  };
};
