import { RakeError } from "@rake/connector-sdk";
import { restLimits } from "./operations.js";

/** Normalizes a configured base URL so relative paths join under its prefix. */
export function normalizeBaseUrl(input: string): URL {
  const url = new URL(input);
  url.search = "";
  url.hash = "";
  if (!url.pathname.endsWith("/")) {
    url.pathname = `${url.pathname}/`;
  }
  return url;
}

function hasUnsafeSegment(pathname: string): boolean {
  for (const raw of pathname.split("/")) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(raw);
    } catch {
      return true;
    }
    // Encoded separators can be decoded by an upstream server into extra path
    // segments, so reject them rather than guessing how it will parse them.
    if (decoded === "." || decoded === ".." || decoded.includes("/") || decoded.includes("\\")) {
      return true;
    }
  }
  return false;
}

function matchesPathPrefix(pathname: string, prefix: string): boolean {
  const normalized = prefix.endsWith("/") ? prefix.slice(0, -1) : prefix;
  return pathname === normalized || pathname.startsWith(`${normalized}/`);
}

function assertWithinBase(url: URL, baseUrl: URL, allowedPathPrefixes: readonly string[]): void {
  if (url.origin !== baseUrl.origin) {
    throw new RakeError("RAKE_PATH_ESCAPE", "Request URL left the configured origin", {
      context: { origin: url.origin, allowedOrigin: baseUrl.origin },
    });
  }
  if (!url.pathname.startsWith(baseUrl.pathname)) {
    throw new RakeError("RAKE_PATH_ESCAPE", "Request URL left the configured base path", {
      context: { path: url.pathname, basePath: baseUrl.pathname },
    });
  }
  if (hasUnsafeSegment(url.pathname)) {
    throw new RakeError("RAKE_PATH_ESCAPE", "Request URL contains an unsafe path segment", {
      context: { path: url.pathname },
    });
  }
  if (
    allowedPathPrefixes.length > 0 &&
    !allowedPathPrefixes.some((prefix) => matchesPathPrefix(url.pathname, prefix))
  ) {
    throw new RakeError("RAKE_PATH_ESCAPE", "Request URL is outside the allowed path prefixes", {
      context: { path: url.pathname, allowedPathPrefixes },
    });
  }
  if (url.username !== "" || url.password !== "") {
    throw new RakeError("RAKE_INVALID_INPUT", "Request URL must not contain credentials", {
      context: { path: url.pathname },
    });
  }
}

/** Resolves a relative request path under the configured base URL. */
export function resolveRequestUrl(
  baseUrl: URL,
  requestPath: string,
  allowedPathPrefixes: readonly string[],
): URL {
  if (
    requestPath.includes("\\") ||
    requestPath.startsWith("//") ||
    /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(requestPath)
  ) {
    throw new RakeError("RAKE_INVALID_INPUT", "Request path must be relative to baseUrl", {
      context: { path: requestPath },
    });
  }
  if (requestPath.includes("?") || requestPath.includes("#")) {
    throw new RakeError(
      "RAKE_INVALID_INPUT",
      "Request path must not contain a query string or fragment; use the query field",
      { context: { path: requestPath } },
    );
  }
  const relative = requestPath.replace(/^\/+/, "");
  let url: URL;
  try {
    url = new URL(relative, baseUrl);
  } catch (error) {
    throw new RakeError("RAKE_INVALID_INPUT", "Request path could not be resolved", {
      cause: error,
      context: { path: requestPath },
    });
  }
  assertWithinBase(url, baseUrl, allowedPathPrefixes);
  if (url.href.length > restLimits.maxUrlLength) {
    throw new RakeError("RAKE_INVALID_INPUT", "Request URL exceeds the maximum length", {
      context: { length: url.href.length, limit: restLimits.maxUrlLength },
    });
  }
  return url;
}

/** Resolves a redirect target, enforcing the same origin and path policy. */
export function resolveRedirectUrl(
  location: string,
  current: URL,
  baseUrl: URL,
  allowedPathPrefixes: readonly string[],
): URL {
  if (location.trim().length === 0) {
    throw new RakeError("RAKE_OPERATION_FAILED", "REST response contained an empty redirect");
  }
  let next: URL;
  try {
    next = new URL(location, current);
  } catch (error) {
    throw new RakeError("RAKE_OPERATION_FAILED", "REST response contained an invalid redirect", {
      cause: error,
    });
  }
  if (next.protocol !== "http:" && next.protocol !== "https:") {
    throw new RakeError("RAKE_PATH_ESCAPE", "Redirect used an unsupported protocol", {
      context: { protocol: next.protocol },
    });
  }
  assertWithinBase(next, baseUrl, allowedPathPrefixes);
  if (next.href.length > restLimits.maxUrlLength) {
    throw new RakeError("RAKE_INVALID_INPUT", "Redirect URL exceeds the maximum length", {
      context: { length: next.href.length, limit: restLimits.maxUrlLength },
    });
  }
  return next;
}

const LINK_ENTRY = /^\s*<([^>]*)>\s*;(.*)$/;
const REL_PARAM = /(?:^|;)\s*rel\s*=\s*"?([^";,]+)"?/i;

/** Returns the `rel="next"` target from an RFC 5988 `Link` header, if any. */
export function parseLinkNext(header: string | undefined): string | undefined {
  if (header === undefined) {
    return undefined;
  }
  for (const entry of header.split(",")) {
    const match = LINK_ENTRY.exec(entry);
    const target = match?.[1];
    const params = match?.[2];
    if (target === undefined || params === undefined) {
      continue;
    }
    const rel = REL_PARAM.exec(params)?.[1];
    if (rel?.split(/\s+/).includes("next") === true) {
      return target;
    }
  }
  return undefined;
}

/**
 * Reads a dot-separated path from parsed JSON. Array segments must be
 * non-negative integer indices. Returns undefined when the path is absent.
 */
export function getJsonPath(value: unknown, path: string | undefined): unknown {
  if (path === undefined) {
    return value;
  }
  let current = value;
  for (const segment of path.split(".")) {
    if (segment.length === 0) {
      return undefined;
    }
    if (Array.isArray(current)) {
      const index = Number(segment);
      if (!Number.isInteger(index) || index < 0 || index >= current.length) {
        return undefined;
      }
      current = current[index];
      continue;
    }
    if (typeof current === "object" && current !== null) {
      if (!Object.hasOwn(current, segment)) {
        return undefined;
      }
      current = (current as Record<string, unknown>)[segment];
      continue;
    }
    return undefined;
  }
  return current;
}
