import { type ConnectorContext, type OperationContext, RakeError } from "@rake/connector-sdk";
import { expect } from "vitest";
import { type RestConfig, restConfigValidator } from "../src/config.js";
import type {
  RestHttpBody,
  RestHttpClient,
  RestHttpRequest,
  RestHttpResponse,
} from "../src/http.js";

export interface LogEntry {
  readonly level: "debug" | "info" | "warn" | "error";
  readonly message: string;
  readonly fields: Readonly<Record<string, unknown>> | undefined;
}

export interface TestContext extends OperationContext {
  readonly logs: LogEntry[];
}

export function makeConfig(overrides: Record<string, unknown> = {}): RestConfig {
  return restConfigValidator.parse({
    baseUrl: "https://api.example.test/v1/",
    ...overrides,
  });
}

export interface ContextOptions {
  readonly secrets?: Readonly<Record<string, string>>;
  readonly signal?: AbortSignal;
  readonly operation?: string;
  readonly maxRecords?: number;
}

export function makeContext(options: ContextOptions = {}): TestContext {
  const secrets = options.secrets ?? {};
  const logs: LogEntry[] = [];
  const record =
    (level: LogEntry["level"]) =>
    (message: string, fields?: Readonly<Record<string, unknown>>): void => {
      logs.push({ level, message, fields });
    };
  return {
    sourceName: "test",
    signal: options.signal ?? new AbortController().signal,
    logger: {
      debug: record("debug"),
      info: record("info"),
      warn: record("warn"),
      error: record("error"),
    },
    secrets: {
      get(reference: string): string {
        const value = secrets[reference];
        if (value === undefined) {
          throw new RakeError("RAKE_CONFIG_INVALID", `Missing test secret ${reference}`);
        }
        return value;
      },
    },
    limits: options.maxRecords === undefined ? {} : { maxRecords: options.maxRecords },
    correlationId: "test",
    timeoutMs: undefined,
    operation: options.operation ?? "test",
    deadline: undefined,
    logs,
  };
}

/** Narrows an operation context to the connector context it extends. */
export function asConnectorContext(context: OperationContext): ConnectorContext {
  return context;
}

export interface FakeResponseSpec {
  readonly status?: number;
  readonly statusText?: string;
  readonly headers?: Readonly<Record<string, string>>;
  /** `null` produces a response without a body stream. */
  readonly body?: string | Uint8Array | readonly (string | Uint8Array)[] | null;
  readonly error?: unknown;
  /** Never resolves until the request signal aborts. */
  readonly hang?: boolean;
}

export interface FakeHttpClientHandle {
  readonly client: RestHttpClient;
  readonly requests: RestHttpRequest[];
  readonly cancelled: { count: number };
}

function toChunks(body: FakeResponseSpec["body"]): Uint8Array[] {
  if (body === null || body === undefined) {
    return [];
  }
  if (typeof body === "string") {
    return [Buffer.from(body, "utf8")];
  }
  if (body instanceof Uint8Array) {
    return [body];
  }
  return body.map((chunk) => (typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk));
}

export function createFakeHttpClient(queued: readonly FakeResponseSpec[]): FakeHttpClientHandle {
  const requests: RestHttpRequest[] = [];
  const cancelled = { count: 0 };
  let index = 0;

  const client: RestHttpClient = async (request) => {
    requests.push(request);
    if (request.signal.aborted) {
      throw new DOMException("The operation was aborted", "AbortError");
    }
    const spec = queued[index];
    index += 1;
    if (spec === undefined) {
      throw new Error(`unexpected HTTP request: ${request.method} ${request.url}`);
    }
    if (spec.error !== undefined) {
      throw spec.error;
    }
    if (spec.hang === true) {
      await new Promise<never>((_resolve, reject) => {
        const onAbort = (): void => {
          reject(new DOMException("The operation was aborted", "AbortError"));
        };
        if (request.signal.aborted) {
          onAbort();
          return;
        }
        request.signal.addEventListener("abort", onAbort, { once: true });
      });
    }

    const chunks = toChunks(spec.body);
    const body: RestHttpBody | null =
      spec.body === null
        ? null
        : {
            async *[Symbol.asyncIterator]() {
              for (const chunk of chunks) {
                if (request.signal.aborted) {
                  throw new DOMException("The operation was aborted", "AbortError");
                }
                yield chunk;
              }
            },
            async cancel() {
              cancelled.count += 1;
            },
          };

    const response: RestHttpResponse = {
      status: spec.status ?? 200,
      statusText: spec.statusText ?? "OK",
      url: request.url,
      headers: Object.fromEntries(
        Object.entries(spec.headers ?? {}).map(([key, value]) => [key.toLowerCase(), value]),
      ),
      body,
    };
    return response;
  };

  return { client, requests, cancelled };
}

export async function expectCode(run: () => Promise<unknown>, code: string): Promise<void> {
  try {
    await run();
  } catch (error) {
    expect(error).toBeInstanceOf(RakeError);
    expect((error as RakeError).code).toBe(code);
    return;
  }
  throw new Error(`Expected rejection with ${code}`);
}
