import { paginateRest, requestRest, restConnector } from "rake-connector-rest";
import { Rake, RakeError } from "rake-runtime";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * Live REST checks against public, read-only APIs.
 *
 * These are opt-in because they depend on the public internet, third-party
 * rate limits, and DNS. Run them with:
 *
 *   RAKE_REST_LIVE=1 pnpm test:integration
 *
 * `RAKE_REST_GITHUB_TOKEN` is optional; without it GitHub applies its
 * unauthenticated rate limit. Every base URL can be overridden to point at an
 * internal mirror or a staging deployment.
 */

function env(name: string): string | undefined {
  const value = process.env[name];
  return value === undefined || value.length === 0 ? undefined : value;
}

function baseUrl(name: string, fallback: string): string {
  return env(name) ?? fallback;
}

const enabled = env("RAKE_REST_LIVE") === "1" || env("RAKE_REST_LIVE") === "true";
const describeLive = enabled ? describe : describe.skip;

const GITHUB_BASE = baseUrl("RAKE_REST_GITHUB_BASE", "https://api.github.com/");
const JSONPLACEHOLDER_BASE = baseUrl(
  "RAKE_REST_JSONPLACEHOLDER_BASE",
  "https://jsonplaceholder.typicode.com/",
);
const HACKER_NEWS_BASE = baseUrl(
  "RAKE_REST_HACKER_NEWS_BASE",
  "https://hacker-news.firebaseio.com/v0/",
);
const OPEN_METEO_BASE = baseUrl("RAKE_REST_OPEN_METEO_BASE", "https://api.open-meteo.com/v1/");
const HTTPBIN_BASE = baseUrl("RAKE_REST_HTTPBIN_BASE", "https://httpbin.org/");
const RAW_GITHUB_BASE = baseUrl("RAKE_REST_RAW_GITHUB_BASE", "https://raw.githubusercontent.com/");

const GITHUB_TOKEN = env("RAKE_REST_GITHUB_TOKEN");
const ECHO_TOKEN = "live-synthetic-token";
const ECHO_TOKEN_SECRET = "rest/live-echo-token";
const GITHUB_TOKEN_SECRET = "rest/live-github-token";
const USER_AGENT = "rake-runtime-live-test/1.0";

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${label} was not a JSON object`);
  }
  return value as Record<string, unknown>;
}

describeLive("REST connector against live public APIs", () => {
  let rake: Rake;

  beforeAll(async () => {
    rake = await Rake.create({
      connectors: [restConnector],
      secrets: {
        get(reference: string): string {
          if (reference === ECHO_TOKEN_SECRET) {
            return ECHO_TOKEN;
          }
          if (reference === GITHUB_TOKEN_SECRET && GITHUB_TOKEN !== undefined) {
            return GITHUB_TOKEN;
          }
          throw new RakeError("RAKE_CONFIG_INVALID", `Unknown live-test secret ${reference}`);
        },
      },
      sources: {
        github: {
          connector: "rest",
          config: {
            baseUrl: GITHUB_BASE,
            userAgent: USER_AGENT,
            timeoutMs: 20_000,
            ...(GITHUB_TOKEN === undefined
              ? {}
              : { auth: { type: "bearer", tokenSecret: GITHUB_TOKEN_SECRET } }),
            pagination: { mode: "link", maxPages: 10, maxRecords: 50, maxTotalBytes: 5_242_880 },
          },
        },
        echo: {
          connector: "rest",
          config: {
            baseUrl: HTTPBIN_BASE,
            userAgent: USER_AGENT,
            timeoutMs: 20_000,
            redirectMode: "follow",
            auth: { type: "bearer", tokenSecret: ECHO_TOKEN_SECRET },
          },
        },
        echoStrict: {
          connector: "rest",
          config: {
            baseUrl: HTTPBIN_BASE,
            userAgent: USER_AGENT,
            timeoutMs: 20_000,
            redirectMode: "error",
          },
        },
        slow: {
          connector: "rest",
          config: {
            baseUrl: HTTPBIN_BASE,
            userAgent: USER_AGENT,
            timeoutMs: 2_000,
            redirectMode: "follow",
          },
        },
        posts: {
          connector: "rest",
          config: { baseUrl: JSONPLACEHOLDER_BASE, userAgent: USER_AGENT, timeoutMs: 20_000 },
        },
        news: {
          connector: "rest",
          config: { baseUrl: HACKER_NEWS_BASE, userAgent: USER_AGENT, timeoutMs: 20_000 },
        },
        weather: {
          connector: "rest",
          config: { baseUrl: OPEN_METEO_BASE, userAgent: USER_AGENT, timeoutMs: 20_000 },
        },
        raw: {
          connector: "rest",
          config: { baseUrl: RAW_GITHUB_BASE, userAgent: USER_AGENT, timeoutMs: 20_000 },
        },
      },
    });
  });

  afterAll(async () => {
    await rake.close();
  });

  it("reads GitHub's REST API and exposes status, headers, and parsed JSON", async () => {
    const response = await requestRest(rake.source("github"), {
      path: "repos/octocat/Hello-World",
    });

    expect(response.status).toBe(200);
    expect(response.format).toBe("json");
    expect(response.contentType).toContain("application/json");
    expect(response.bytes).toBeGreaterThan(0);
    expect(response.headers["x-ratelimit-limit"]).toBeDefined();
    expect(response.body).toMatchObject({ full_name: "octocat/Hello-World", private: false });
  });

  it("paginates a real GitHub collection by following RFC 5988 Link headers", async () => {
    const records: unknown[] = [];
    for await (const record of paginateRest(rake.source("github"), {
      path: "users/octocat/repos",
      query: { per_page: 2 },
    })) {
      records.push(record);
    }

    expect(records.length).toBeGreaterThanOrEqual(4);
    const ids = records.map((record) => asRecord(record, "GitHub repository").id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const record of records) {
      expect(record).toMatchObject({ owner: { login: "octocat" } });
    }
  });

  it("sends a HEAD request without reading a body", async () => {
    const response = await requestRest(rake.source("github"), {
      path: "repos/octocat/Hello-World",
      method: "HEAD",
    });

    expect(response.status).toBe(200);
    expect(response.bytes).toBe(0);
    expect(response.body).toBeNull();
  });

  it("reads JSON from JSONPlaceholder", async () => {
    const response = await requestRest(rake.source("posts"), { path: "posts/1" });
    expect(response.status).toBe(200);
    expect(response.format).toBe("json");
    expect(response.body).toMatchObject({ userId: 1, id: 1, title: expect.any(String) });
  });

  it("reads a single item from the Hacker News Firebase API", async () => {
    const response = await requestRest(rake.source("news"), { path: "item/8863.json" });
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      id: 8863,
      type: "story",
      by: "dhouston",
      title: "My YC app: Dropbox - Throw away your USB drive",
    });
  });

  it("passes numeric and string query parameters to Open-Meteo", async () => {
    const response = await requestRest(rake.source("weather"), {
      path: "forecast",
      query: { latitude: 52.52, longitude: 13.41, current: "temperature_2m" },
    });

    expect(response.status).toBe(200);
    const body = asRecord(response.body, "weather response");
    // Open-Meteo snaps the requested coordinates to its model grid.
    expect(Math.abs(Number(body.latitude) - 52.52)).toBeLessThan(0.1);
    expect(Math.abs(Number(body.longitude) - 13.41)).toBeLessThan(0.1);
    const current = asRecord(body.current, "current weather");
    expect(typeof current.temperature_2m).toBe("number");
    expect(typeof current.time).toBe("string");
  });

  it("decodes a plain-text response from raw.githubusercontent.com", async () => {
    const response = await requestRest(rake.source("raw"), {
      path: "octocat/Hello-World/master/README",
    });

    expect(response.status).toBe(200);
    expect(response.format).toBe("text");
    expect(response.contentType).toContain("text/plain");
    expect(typeof response.body).toBe("string");
    expect((response.body as string).trim().length).toBeGreaterThan(0);
  });

  it("sends the configured user agent and bearer token to a live server", async () => {
    const response = await requestRest(rake.source("echo"), { path: "headers" });
    expect(response.status).toBe(200);

    const headers = asRecord(asRecord(response.body, "httpbin response").headers, "echoed headers");
    expect(headers.Authorization).toBe(`Bearer ${ECHO_TOKEN}`);
    expect(headers["User-Agent"]).toBe(USER_AGENT);
  });

  it("follows a same-origin redirect when configured and rejects it otherwise", async () => {
    const followed = await requestRest(rake.source("echo"), { path: "redirect/1" });
    expect(followed.status).toBe(200);
    expect(followed.body).toMatchObject({ url: expect.stringContaining("/get") });

    await expect(
      requestRest(rake.source("echoStrict"), { path: "redirect/1" }),
    ).rejects.toMatchObject({
      code: "RAKE_OPERATION_FAILED",
      context: { status: 302 },
    });
  });

  it("maps a real GitHub 404 to RAKE_OPERATION_FAILED without leaking secrets", async () => {
    const error = await requestRest(rake.source("github"), {
      path: "repos/octocat/does-not-exist-rake-live",
    }).then(
      () => {
        throw new Error("Expected the GitHub 404 request to fail");
      },
      (reason: unknown) => reason,
    );

    expect(error).toMatchObject({ code: "RAKE_OPERATION_FAILED", context: { status: 404 } });
    expect(JSON.stringify(error)).not.toContain(GITHUB_TOKEN ?? ECHO_TOKEN);
  });

  it("times out against a live slow endpoint", async () => {
    await expect(requestRest(rake.source("slow"), { path: "delay/10" })).rejects.toMatchObject({
      code: "RAKE_TIMEOUT",
      context: { timeoutMs: 2_000 },
    });
  });

  it("aborts an in-flight live request", async () => {
    const pending = requestRest(
      rake.source("echo"),
      { path: "delay/10" },
      { signal: AbortSignal.timeout(150) },
    );
    await expect(pending).rejects.toMatchObject({ code: "RAKE_ABORTED" });
  });

  it("refuses to leave the configured origin through an absolute path", async () => {
    await expect(
      requestRest(rake.source("github"), { path: "https://example.com/" }),
    ).rejects.toMatchObject({ code: "RAKE_INVALID_INPUT" });
  });

  it("reports healthy for a reachable origin", async () => {
    const health = await rake.source("github").healthCheck();
    expect(health.status).toBe("healthy");
  });
});
