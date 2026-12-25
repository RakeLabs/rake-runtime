import { RakeError } from "@rake/connector-sdk";
import { describe, expect, it } from "vitest";
import { restConfigSchema, restConfigValidator } from "../src/config.js";

function base(): Record<string, unknown> {
  return { baseUrl: "https://api.example.test/v1/" };
}

describe("REST configuration", () => {
  it("applies safe defaults", () => {
    const config = restConfigValidator.parse(base());
    expect(config.allowInsecureHttp).toBe(false);
    expect(config.allowedPathPrefixes).toEqual([]);
    expect(config.allowedMethods).toEqual(["GET", "HEAD"]);
    expect(config.timeoutMs).toBe(15_000);
    expect(config.maxResponseBytes).toBe(5 * 1024 * 1024);
    expect(config.maxRequestBodyBytes).toBe(1024 * 1024);
    expect(config.redirectMode).toBe("error");
    expect(config.maxRedirects).toBe(3);
    expect(config.failOnHttpError).toBe(true);
    expect(config.userAgent).toBe("rake-runtime/0.0.0");
    expect(config.auth).toEqual({ type: "none" });
    expect(config.pagination).toMatchObject({
      mode: "none",
      maxPages: 100,
      maxRecords: 10_000,
      maxTotalBytes: 64 * 1024 * 1024,
    });
  });

  it("allows plain HTTP only with explicit opt-in", () => {
    expect(() => restConfigValidator.parse({ baseUrl: "http://api.example.test/" })).toThrow(
      RakeError,
    );
    expect(
      restConfigValidator.parse({
        baseUrl: "http://api.example.test/",
        allowInsecureHttp: true,
      }).allowInsecureHttp,
    ).toBe(true);
  });

  it("rejects credentials, query strings, fragments, and non-http protocols", () => {
    for (const baseUrl of [
      "https://user:pass@api.example.test/",
      "https://api.example.test/?token=x",
      "https://api.example.test/#fragment",
      "ftp://api.example.test/",
      "not-a-url",
    ]) {
      expect(() => restConfigValidator.parse({ baseUrl })).toThrow(RakeError);
    }
  });

  it("validates allowed path prefixes against the base path", () => {
    expect(
      restConfigValidator.parse({
        ...base(),
        allowedPathPrefixes: ["/v1/users/", "/v1/orders/"],
      }).allowedPathPrefixes,
    ).toHaveLength(2);

    expect(() =>
      restConfigValidator.parse({ ...base(), allowedPathPrefixes: ["v1/users/"] }),
    ).toThrow(RakeError);
    expect(() =>
      restConfigValidator.parse({ ...base(), allowedPathPrefixes: ["/other/"] }),
    ).toThrow(RakeError);
    expect(() =>
      restConfigValidator.parse({ ...base(), allowedPathPrefixes: ["/v1/a/", "/v1/a/"] }),
    ).toThrow(RakeError);
    expect(() =>
      restConfigValidator.parse({ ...base(), allowedPathPrefixes: ["/v1/a?x=1"] }),
    ).toThrow(RakeError);
  });

  it("rejects duplicate, empty, or unknown HTTP methods", () => {
    expect(() => restConfigValidator.parse({ ...base(), allowedMethods: ["GET", "GET"] })).toThrow(
      RakeError,
    );
    expect(() => restConfigValidator.parse({ ...base(), allowedMethods: [] })).toThrow(RakeError);
    expect(() => restConfigValidator.parse({ ...base(), allowedMethods: ["TRACE"] })).toThrow(
      RakeError,
    );
    expect(
      restConfigValidator.parse({
        ...base(),
        allowedMethods: ["GET", "POST"],
      }).allowedMethods,
    ).toEqual(["GET", "POST"]);
  });

  it("parses auth variants and rejects unsafe custom headers", () => {
    expect(
      restConfigValidator.parse({
        ...base(),
        auth: { type: "bearer", tokenSecret: "api/token" },
      }).auth,
    ).toEqual({ type: "bearer", tokenSecret: "api/token" });
    expect(
      restConfigValidator.parse({
        ...base(),
        auth: { type: "basic", username: "svc", passwordSecret: "api/password" },
      }).auth,
    ).toEqual({ type: "basic", username: "svc", passwordSecret: "api/password" });
    expect(
      restConfigValidator.parse({
        ...base(),
        auth: { type: "header", name: "X-API-Key", valueSecret: "api/key" },
      }).auth,
    ).toEqual({ type: "header", name: "X-API-Key", valueSecret: "api/key" });

    expect(() =>
      restConfigValidator.parse({
        ...base(),
        auth: { type: "header", name: "Host", valueSecret: "api/key" },
      }),
    ).toThrow(RakeError);
    expect(() =>
      restConfigValidator.parse({
        ...base(),
        auth: { type: "header", name: "Bad Header", valueSecret: "api/key" },
      }),
    ).toThrow(RakeError);
    expect(() => restConfigValidator.parse({ ...base(), auth: { type: "unknown" } })).toThrow(
      RakeError,
    );
  });

  it("requires nextPath for JSON pagination and rejects it elsewhere", () => {
    expect(() => restConfigValidator.parse({ ...base(), pagination: { mode: "json" } })).toThrow(
      RakeError,
    );
    expect(
      restConfigValidator.parse({
        ...base(),
        pagination: { mode: "json", nextPath: "meta.next" },
      }).pagination.nextPath,
    ).toBe("meta.next");
    expect(() =>
      restConfigValidator.parse({
        ...base(),
        pagination: { mode: "link", nextPath: "meta.next" },
      }),
    ).toThrow(RakeError);
  });

  it("rejects unknown settings and reports structured issues", () => {
    expect(() => restConfigValidator.parse({ ...base(), unknown: true })).toThrow(RakeError);
    try {
      restConfigValidator.parse({ baseUrl: "http://api.example.test/", timeoutMs: 0 });
      throw new Error("expected rejection");
    } catch (error) {
      expect(error).toBeInstanceOf(RakeError);
      const issues = (error as RakeError).context.issues as readonly { path: string }[];
      expect(issues.some((issue) => issue.path === "baseUrl")).toBe(true);
      expect(issues.some((issue) => issue.path === "timeoutMs")).toBe(true);
    }
  });

  it("exposes a JSON schema and the underlying schema", () => {
    const schema = restConfigValidator.toJsonSchema();
    expect(schema.type).toBe("object");
    expect(restConfigSchema.safeParse(base()).success).toBe(true);
  });
});
