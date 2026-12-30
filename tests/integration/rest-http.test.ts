import http from "node:http";
import type { AddressInfo } from "node:net";
import { paginateRest, requestRest, restConnector } from "rake-connector-rest";
import { Rake, RakeError } from "rake-runtime";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

function json(response: http.ServerResponse, status: number, value: unknown): void {
  const body = JSON.stringify(value);
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
  });
  response.end(body);
}

let server: http.Server;
let rake: Rake;
let baseUrl: string;

beforeAll(async () => {
  server = http.createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://localhost");
    const authorization = request.headers.authorization ?? null;
    const userAgent = request.headers["user-agent"] ?? null;

    if (url.pathname === "/api/") {
      response.writeHead(204);
      response.end();
      return;
    }
    if (url.pathname === "/api/echo") {
      json(response, 200, {
        method: request.method,
        authorization,
        userAgent,
        query: Object.fromEntries(
          [...new Set(url.searchParams.keys())].map((key) => [key, url.searchParams.getAll(key)]),
        ),
      });
      return;
    }
    if (url.pathname === "/api/redirect") {
      response.writeHead(302, { location: "/api/echo" });
      response.end();
      return;
    }
    if (url.pathname === "/api/slow") {
      // Deliberately never responds; the client must abort.
      return;
    }
    if (url.pathname === "/api/large") {
      response.writeHead(200, { "content-type": "text/plain" });
      response.end("x".repeat(100));
      return;
    }
    if (url.pathname === "/api/items") {
      const page = url.searchParams.get("page");
      if (page === "2") {
        json(response, 200, { data: [{ id: 3 }], meta: {} });
      } else {
        json(response, 200, {
          data: [{ id: 1 }, { id: 2 }],
          meta: { next: "items?page=2" },
        });
      }
      return;
    }
    json(response, 404, { error: "not found" });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${String(address.port)}/api/`;

  rake = await Rake.create({
    connectors: [restConnector],
    secrets: {
      get(reference: string): string {
        if (reference === "api/token") {
          return "integration-secret-token";
        }
        throw new RakeError("RAKE_CONFIG_INVALID", `Unknown test secret ${reference}`);
      },
    },
    sources: {
      api: {
        connector: "rest",
        config: {
          baseUrl,
          allowInsecureHttp: true,
          auth: { type: "bearer", tokenSecret: "api/token" },
          pagination: { mode: "json", recordsPath: "data", nextPath: "meta.next" },
        },
      },
      follow: {
        connector: "rest",
        config: {
          baseUrl,
          allowInsecureHttp: true,
          auth: { type: "bearer", tokenSecret: "api/token" },
          redirectMode: "follow",
        },
      },
      small: {
        connector: "rest",
        config: {
          baseUrl,
          allowInsecureHttp: true,
          auth: { type: "bearer", tokenSecret: "api/token" },
          maxResponseBytes: 10,
        },
      },
    },
  });
});

afterAll(async () => {
  await rake.close();
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error === undefined) {
        resolve();
      } else {
        reject(error);
      }
    });
  });
});

describe("REST connector over a real HTTP server", () => {
  it("declares only the API capabilities it implements", () => {
    const source = rake.source("api");
    expect(source.supports("api.request")).toBe(true);
    expect(source.supports("api.paginate")).toBe(true);
    expect(source.supports("database.query")).toBe(false);
  });

  it("sends auth, query parameters, and a user agent to the configured origin", async () => {
    const response = await requestRest(rake.source("api"), {
      path: "echo",
      query: { q: ["a", "b"] },
    });
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      method: "GET",
      authorization: "Bearer integration-secret-token",
      userAgent: "rake-runtime/0.1.0",
      query: { q: ["a", "b"] },
    });
  });

  it("rejects redirects by default and follows them when configured", async () => {
    await expect(requestRest(rake.source("api"), { path: "redirect" })).rejects.toMatchObject({
      code: "RAKE_OPERATION_FAILED",
    });

    const followed = await requestRest(rake.source("follow"), { path: "redirect" });
    expect(followed.body).toMatchObject({
      method: "GET",
      authorization: "Bearer integration-secret-token",
    });
  });

  it("streams records across real paginated responses", async () => {
    const records: unknown[] = [];
    for await (const record of paginateRest(rake.source("api"), { path: "items" })) {
      records.push(record);
    }
    expect(records).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);
  });

  it("enforces the response byte limit", async () => {
    await expect(requestRest(rake.source("small"), { path: "large" })).rejects.toMatchObject({
      code: "RAKE_LIMIT_EXCEEDED",
    });
  });

  it("aborts an in-flight request", async () => {
    const controller = new AbortController();
    const pending = rake
      .source("api")
      .execute("request", { path: "slow" }, { signal: controller.signal });
    setTimeout(() => controller.abort(), 20);
    await expect(pending).rejects.toMatchObject({ code: "RAKE_ABORTED" });
  });

  it("probes health and reports HTTP errors", async () => {
    expect((await rake.source("api").healthCheck()).status).toBe("healthy");
    await expect(requestRest(rake.source("api"), { path: "missing" })).rejects.toMatchObject({
      code: "RAKE_OPERATION_FAILED",
    });
  });
});
