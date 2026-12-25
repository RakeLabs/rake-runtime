import {
  type ConnectorContext,
  type ConnectorFactory,
  type ConnectorInstance,
  defineConnector,
  type HealthStatus,
  isRakeError,
  type OperationContext,
  RakeError,
} from "@rake/connector-sdk";
import { type RestConfig, restConfigValidator } from "./config.js";
import {
  fetchHttpClient,
  type RestHttpBody,
  type RestHttpClient,
  type RestHttpResponse,
} from "./http.js";
import { restManifest } from "./manifest.js";
import {
  getJsonPath,
  normalizeBaseUrl,
  parseLinkNext,
  resolveRedirectUrl,
  resolveRequestUrl,
} from "./paths.js";
import {
  type PaginateInputParsed,
  paginateInputSchema,
  parseInput,
  type RequestInputParsed,
  requestInputSchema,
  type RestMethod,
  type RestResponse,
  restLimits,
} from "./operations.js";

const BODY_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

interface AuthHeader {
  readonly name: string;
  readonly value: string;
}

async function resolveSecret(
  reference: string,
  context: ConnectorContext,
  purpose: string,
): Promise<string> {
  let value: unknown;
  try {
    value = await context.secrets.get(reference);
  } catch (error) {
    throw isRakeError(error)
      ? error
      : new RakeError("RAKE_CONFIG_INVALID", `Failed to resolve REST ${purpose} secret`, {
          cause: error,
          context: { reference },
        });
  }
  if (typeof value !== "string" || value.length === 0) {
    throw new RakeError(
      "RAKE_CONFIG_INVALID",
      `REST ${purpose} secret did not resolve to a non-empty string`,
      { context: { reference } },
    );
  }
  return value;
}

async function resolveAuth(
  auth: RestConfig["auth"],
  context: ConnectorContext,
): Promise<AuthHeader | undefined> {
  switch (auth.type) {
    case "none":
      return undefined;
    case "bearer": {
      const token = await resolveSecret(auth.tokenSecret, context, "bearer token");
      return { name: "authorization", value: `Bearer ${token}` };
    }
    case "basic": {
      const password = await resolveSecret(auth.passwordSecret, context, "basic password");
      const encoded = Buffer.from(`${auth.username}:${password}`, "utf8").toString("base64");
      return { name: "authorization", value: `Basic ${encoded}` };
    }
    case "header": {
      const value = await resolveSecret(auth.valueSecret, context, "header");
      return { name: auth.name.toLowerCase(), value };
    }
  }
}

async function discardBody(response: RestHttpResponse): Promise<void> {
  try {
    await response.body?.cancel?.();
  } catch {
    // Releasing an already-broken stream is best effort.
  }
}

function isSuccessful(status: number): boolean {
  return status >= 200 && status < 300;
}

function isJsonContentType(contentType: string | undefined): boolean {
  return contentType !== undefined && /^application\/(?:[a-z0-9.+-]*\+)?json\b/i.test(contentType);
}

class RestConnector implements ConnectorInstance {
  readonly manifest = restManifest;
  readonly #config: RestConfig;
  readonly #http: RestHttpClient;
  #baseUrl: URL | undefined;
  #authHeader: AuthHeader | undefined;

  constructor(config: RestConfig, http: RestHttpClient) {
    this.#config = config;
    this.#http = http;
  }

  async connect(context: ConnectorContext): Promise<void> {
    if (this.#baseUrl !== undefined) {
      return;
    }
    const baseUrl = normalizeBaseUrl(this.#config.baseUrl);
    const authHeader = await resolveAuth(this.#config.auth, context);
    this.#baseUrl = baseUrl;
    this.#authHeader = authHeader;
    context.logger.debug("REST connector configured", {
      baseUrl: baseUrl.href,
      redirectMode: this.#config.redirectMode,
      allowedMethods: this.#config.allowedMethods,
    });
  }

  async execute(operation: string, input: unknown, context: OperationContext): Promise<unknown> {
    if (operation !== "request") {
      throw new RakeError(
        "RAKE_OPERATION_UNSUPPORTED",
        `REST connector does not support operation "${operation}"`,
        { context: { operation } },
      );
    }
    return this.#request(parseInput(requestInputSchema, input, operation), context);
  }

  stream(operation: string, input: unknown, context: OperationContext): AsyncIterable<unknown> {
    if (operation !== "paginate") {
      throw new RakeError(
        "RAKE_OPERATION_UNSUPPORTED",
        `REST connector does not support streaming operation "${operation}"`,
        { context: { operation } },
      );
    }
    return this.#paginate(parseInput(paginateInputSchema, input, operation), context);
  }

  async healthCheck(context: ConnectorContext): Promise<HealthStatus> {
    const baseUrl = this.#baseUrl;
    if (baseUrl === undefined) {
      return { status: "unhealthy", message: "REST connector is not connected" };
    }
    const probeMethod = this.#config.allowedMethods.includes("HEAD")
      ? "HEAD"
      : this.#config.allowedMethods.includes("GET")
        ? "GET"
        : undefined;
    if (probeMethod === undefined) {
      return {
        status: "unhealthy",
        message: "REST health check requires HEAD or GET to be allowed",
      };
    }
    const timeoutSignal = AbortSignal.timeout(this.#config.timeoutMs);
    const signal = AbortSignal.any([context.signal, timeoutSignal]);
    try {
      const response = await this.#http({
        url: baseUrl.href,
        method: probeMethod,
        headers: this.#headers(false),
        signal,
      });
      await discardBody(response);
      return {
        status: "healthy",
        details: {
          baseUrl: `${baseUrl.origin}${baseUrl.pathname}`,
          probeStatus: response.status,
        },
      };
    } catch (error) {
      return {
        status: "unhealthy",
        message: "REST health check failed",
        details: {
          baseUrl: `${baseUrl.origin}${baseUrl.pathname}`,
          ...(isRakeError(error) ? { code: error.code } : {}),
        },
      };
    }
  }

  async close(): Promise<void> {
    this.#baseUrl = undefined;
    this.#authHeader = undefined;
  }

  #requireBaseUrl(): URL {
    if (this.#baseUrl === undefined) {
      throw new RakeError("RAKE_CONNECTION_FAILED", "REST connector is not connected");
    }
    return this.#baseUrl;
  }

  #headers(hasBody: boolean): Record<string, string> {
    const headers: Record<string, string> = {
      accept: "application/json",
      "user-agent": this.#config.userAgent,
    };
    if (this.#authHeader !== undefined) {
      headers[this.#authHeader.name] = this.#authHeader.value;
    }
    if (hasBody) {
      headers["content-type"] = "application/json";
    }
    return headers;
  }

  #assertMethodAllowed(method: RestMethod): void {
    if (!this.#config.allowedMethods.includes(method)) {
      throw new RakeError("RAKE_INVALID_INPUT", `REST method ${method} is not allowed`, {
        context: { method, allowed: this.#config.allowedMethods },
      });
    }
  }

  #resolveTarget(requestPath: string, query: RequestInputParsed["query"]): URL {
    const baseUrl = this.#requireBaseUrl();
    const url = resolveRequestUrl(baseUrl, requestPath, this.#config.allowedPathPrefixes);
    for (const [key, value] of Object.entries(query)) {
      const values = Array.isArray(value) ? value : [value];
      for (const item of values) {
        url.searchParams.append(key, String(item));
      }
    }
    if (url.href.length > restLimits.maxUrlLength) {
      throw new RakeError("RAKE_INVALID_INPUT", "Request URL exceeds the maximum length", {
        context: { length: url.href.length, limit: restLimits.maxUrlLength },
      });
    }
    return url;
  }

  #encodeBody(value: unknown): Uint8Array | undefined {
    if (value === undefined) {
      return undefined;
    }
    let text: string | undefined;
    try {
      text = JSON.stringify(value);
    } catch (error) {
      throw new RakeError("RAKE_INVALID_INPUT", "REST request body is not JSON-serializable", {
        cause: error,
      });
    }
    if (text === undefined) {
      throw new RakeError("RAKE_INVALID_INPUT", "REST request body is not JSON-serializable");
    }
    const bytes = Buffer.from(text, "utf8");
    if (bytes.byteLength > this.#config.maxRequestBodyBytes) {
      throw new RakeError(
        "RAKE_LIMIT_EXCEEDED",
        `REST request body exceeds maxRequestBodyBytes (${String(this.#config.maxRequestBodyBytes)})`,
        { context: { bytes: bytes.byteLength, limit: this.#config.maxRequestBodyBytes } },
      );
    }
    return bytes;
  }

  async #request(input: RequestInputParsed, context: OperationContext): Promise<RestResponse> {
    const method = input.method;
    this.#assertMethodAllowed(method);
    if (input.body !== undefined && !BODY_METHODS.has(method)) {
      throw new RakeError(
        "RAKE_INVALID_INPUT",
        `REST method ${method} does not accept a request body`,
        { context: { method } },
      );
    }
    const body = this.#encodeBody(input.body);
    const url = this.#resolveTarget(input.path, input.query);
    return this.#perform(method, url, body, context);
  }

  async *#paginate(
    input: PaginateInputParsed,
    context: OperationContext,
  ): AsyncGenerator<unknown, void, undefined> {
    const pagination = this.#config.pagination;
    if (!this.#config.allowedMethods.includes("GET")) {
      throw new RakeError("RAKE_INVALID_INPUT", "Pagination requires GET to be allowed", {
        context: { allowed: this.#config.allowedMethods },
      });
    }
    const limit = Math.min(
      pagination.maxRecords,
      context.limits.maxRecords ?? pagination.maxRecords,
    );
    let url = this.#resolveTarget(input.path, input.query);
    let totalBytes = 0;
    let count = 0;

    for (let page = 0; page < pagination.maxPages; page += 1) {
      this.#assertNotAborted(context);
      const result = await this.#perform("GET", url, undefined, context);
      totalBytes += result.bytes;
      if (totalBytes > pagination.maxTotalBytes) {
        throw new RakeError(
          "RAKE_LIMIT_EXCEEDED",
          `REST pagination exceeded maxTotalBytes (${String(pagination.maxTotalBytes)})`,
          { context: { limit: pagination.maxTotalBytes, totalBytes } },
        );
      }
      if (result.format !== "json") {
        throw new RakeError("RAKE_OPERATION_FAILED", "REST pagination requires a JSON response");
      }
      const records = getJsonPath(result.body, pagination.recordsPath);
      if (!Array.isArray(records)) {
        throw new RakeError(
          "RAKE_OPERATION_FAILED",
          "REST pagination response did not contain an array of records",
          { context: { recordsPath: pagination.recordsPath ?? "(top level)" } },
        );
      }
      for (const record of records) {
        this.#assertNotAborted(context);
        count += 1;
        if (count > limit) {
          throw new RakeError(
            "RAKE_LIMIT_EXCEEDED",
            `REST pagination exceeded its record limit (${String(limit)})`,
            { context: { limit } },
          );
        }
        yield record;
      }

      const next = this.#nextPageUrl(pagination, result, url);
      if (next === undefined) {
        return;
      }
      if (page + 1 >= pagination.maxPages) {
        throw new RakeError(
          "RAKE_LIMIT_EXCEEDED",
          `REST pagination exceeded maxPages (${String(pagination.maxPages)})`,
          { context: { limit: pagination.maxPages } },
        );
      }
      url = next;
    }
  }

  #nextPageUrl(
    pagination: RestConfig["pagination"],
    result: RestResponse,
    current: URL,
  ): URL | undefined {
    if (pagination.mode === "none") {
      return undefined;
    }
    if (pagination.mode === "link") {
      const target = parseLinkNext(result.headers.link);
      if (target === undefined) {
        return undefined;
      }
      return resolveRedirectUrl(
        target,
        current,
        this.#requireBaseUrl(),
        this.#config.allowedPathPrefixes,
      );
    }
    const nextPath = pagination.nextPath;
    if (nextPath === undefined) {
      throw new RakeError("RAKE_CONFIG_INVALID", "REST pagination JSON mode has no nextPath");
    }
    const value = getJsonPath(result.body, nextPath);
    if (value === undefined || value === null) {
      return undefined;
    }
    if (typeof value !== "string") {
      throw new RakeError(
        "RAKE_OPERATION_FAILED",
        "REST pagination nextPath did not resolve to a string",
        { context: { nextPath } },
      );
    }
    return resolveRedirectUrl(
      value,
      current,
      this.#requireBaseUrl(),
      this.#config.allowedPathPrefixes,
    );
  }

  async #perform(
    method: string,
    url: URL,
    body: Uint8Array | undefined,
    context: OperationContext,
  ): Promise<RestResponse> {
    const timeoutSignal = AbortSignal.timeout(this.#config.timeoutMs);
    const signal = AbortSignal.any([context.signal, timeoutSignal]);
    try {
      const { response, url: finalUrl } = await this.#fetchWithRedirects(method, url, body, signal);
      const manualRedirect =
        this.#config.redirectMode === "manual" && REDIRECT_STATUSES.has(response.status);
      if (this.#config.failOnHttpError && !isSuccessful(response.status) && !manualRedirect) {
        await discardBody(response);
        throw new RakeError(
          "RAKE_OPERATION_FAILED",
          `REST request failed with status ${String(response.status)}`,
          { context: { method, status: response.status, url: finalUrl.href } },
        );
      }
      const bytes = await this.#readBounded(response.body, context);
      return this.#interpret(response, finalUrl, bytes);
    } catch (error) {
      if (context.signal.aborted) {
        throw new RakeError("RAKE_ABORTED", "REST operation was aborted", {
          context: { method },
        });
      }
      if (timeoutSignal.aborted) {
        throw new RakeError("RAKE_TIMEOUT", "REST request timed out", {
          context: { method, timeoutMs: this.#config.timeoutMs },
        });
      }
      if (isRakeError(error)) {
        throw error;
      }
      throw new RakeError("RAKE_OPERATION_FAILED", "REST request failed", {
        cause: error,
        context: { method, url: url.href },
      });
    }
  }

  async #fetchWithRedirects(
    method: string,
    url: URL,
    body: Uint8Array | undefined,
    signal: AbortSignal,
  ): Promise<{ readonly response: RestHttpResponse; readonly url: URL }> {
    let current = url;
    let currentMethod = method;
    let currentBody = body;
    let redirects = 0;

    while (true) {
      const response = await this.#http({
        url: current.href,
        method: currentMethod,
        headers: this.#headers(currentBody !== undefined),
        ...(currentBody === undefined ? {} : { body: currentBody }),
        signal,
      });
      const location = response.headers.location;
      if (!REDIRECT_STATUSES.has(response.status) || location === undefined) {
        return { response, url: current };
      }
      if (this.#config.redirectMode === "error") {
        await discardBody(response);
        throw new RakeError(
          "RAKE_OPERATION_FAILED",
          "REST request was redirected but redirectMode is error",
          { context: { status: response.status, url: current.href } },
        );
      }
      if (this.#config.redirectMode === "manual") {
        return { response, url: current };
      }

      redirects += 1;
      if (redirects > this.#config.maxRedirects) {
        await discardBody(response);
        throw new RakeError(
          "RAKE_LIMIT_EXCEEDED",
          `REST redirect limit exceeded (${String(this.#config.maxRedirects)})`,
          { context: { limit: this.#config.maxRedirects } },
        );
      }
      let next: URL;
      try {
        next = resolveRedirectUrl(
          location,
          current,
          this.#requireBaseUrl(),
          this.#config.allowedPathPrefixes,
        );
      } catch (error) {
        await discardBody(response);
        throw error;
      }
      if (
        response.status === 303 ||
        ((response.status === 301 || response.status === 302) && currentMethod === "POST")
      ) {
        currentMethod = "GET";
        currentBody = undefined;
      }
      await discardBody(response);
      current = next;
    }
  }

  async #readBounded(body: RestHttpBody | null, context: OperationContext): Promise<Uint8Array> {
    if (body === null) {
      return new Uint8Array(0);
    }
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for await (const chunk of body) {
        this.#assertNotAborted(context);
        total += chunk.byteLength;
        if (total > this.#config.maxResponseBytes) {
          throw new RakeError(
            "RAKE_LIMIT_EXCEEDED",
            `REST response exceeded maxResponseBytes (${String(this.#config.maxResponseBytes)})`,
            { context: { limit: this.#config.maxResponseBytes, totalBytes: total } },
          );
        }
        chunks.push(chunk);
      }
    } catch (error) {
      try {
        await body.cancel?.();
      } catch {
        // Best effort.
      }
      throw error;
    }
    return Buffer.concat(chunks, total);
  }

  #interpret(response: RestHttpResponse, finalUrl: URL, bytes: Uint8Array): RestResponse {
    const contentType = response.headers["content-type"];
    const json = isJsonContentType(contentType);
    const text = new TextDecoder("utf-8").decode(bytes);
    const common = {
      status: response.status,
      statusText: response.statusText,
      url: finalUrl.href,
      headers: response.headers,
      contentType,
      bytes: bytes.byteLength,
    };
    if (text.trim().length === 0) {
      return { ...common, format: json ? "json" : "text", body: null };
    }
    if (!json) {
      return { ...common, format: "text", body: text };
    }
    try {
      return { ...common, format: "json", body: JSON.parse(text) as unknown };
    } catch (error) {
      throw new RakeError("RAKE_OPERATION_FAILED", "REST response was not valid JSON", {
        cause: error,
        context: { status: response.status },
      });
    }
  }

  #assertNotAborted(context: OperationContext): void {
    if (context.signal.aborted) {
      throw new RakeError("RAKE_ABORTED", "REST operation was aborted", {
        context: { operation: context.operation },
      });
    }
  }
}

/**
 * Creates a REST connector factory with an injectable HTTP client. Tests use
 * this to exercise policy, pagination, and cleanup without a network.
 */
export function createRestConnector(http: RestHttpClient = fetchHttpClient): ConnectorFactory {
  return defineConnector<RestConfig>({
    id: restManifest.id,
    name: restManifest.name,
    version: restManifest.version,
    family: restManifest.family,
    capabilities: restManifest.capabilities,
    operations: restManifest.operations,
    configValidator: restConfigValidator,
    create: (config) => new RestConnector(config, http),
  });
}

/**
 * REST connector factory.
 *
 * Operations: `request` and `paginate` (streamed). Requests stay inside the
 * configured origin, base path, method allow-list, response-size limit, and
 * redirect policy. Mutating methods and plain HTTP require explicit opt-in.
 */
export const restConnector: ConnectorFactory = createRestConnector();
