import { RakeError } from "@rake/connector-sdk";
import { describe, expect, it } from "vitest";
import {
  getJsonPath,
  normalizeBaseUrl,
  parseLinkNext,
  resolveRedirectUrl,
  resolveRequestUrl,
} from "../src/paths.js";

function expectCode(run: () => unknown, code: string): void {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(RakeError);
    expect((error as RakeError).code).toBe(code);
    return;
  }
  throw new Error(`Expected throw with ${code}`);
}

const base = normalizeBaseUrl("https://api.example.test/v1/");

describe("REST URL policy", () => {
  it("normalizes a base URL to a directory prefix", () => {
    expect(normalizeBaseUrl("https://api.example.test/v1").pathname).toBe("/v1/");
    expect(normalizeBaseUrl("https://api.example.test").pathname).toBe("/");
    expect(normalizeBaseUrl("https://api.example.test/v1/?x=1#h").href).toBe(
      "https://api.example.test/v1/",
    );
  });

  it("resolves relative and slash-prefixed paths under the base", () => {
    expect(resolveRequestUrl(base, "users", []).href).toBe("https://api.example.test/v1/users");
    expect(resolveRequestUrl(base, "/users", []).href).toBe("https://api.example.test/v1/users");
    expect(resolveRequestUrl(base, "/", []).href).toBe("https://api.example.test/v1/");
  });

  it("rejects absolute, protocol-relative, and non-path inputs", () => {
    for (const path of ["https://evil.test/x", "//evil.test/x", "a\\b", "a?x=1", "a#fragment"]) {
      expectCode(() => resolveRequestUrl(base, path, []), "RAKE_INVALID_INPUT");
    }
  });

  it("rejects escapes above the base path and unsafe segments", () => {
    expectCode(() => resolveRequestUrl(base, "../secret", []), "RAKE_PATH_ESCAPE");
    expectCode(() => resolveRequestUrl(base, "%2e%2e/secret", []), "RAKE_PATH_ESCAPE");
    // The URL parser normalizes this back inside /v1/, which is safe.
    expect(resolveRequestUrl(base, "a/%2e%2e/secret", []).pathname).toBe("/v1/secret");
    // Encoded separators could change meaning if a server decodes them again.
    expectCode(() => resolveRequestUrl(base, "a%2F..%2Fsecret", []), "RAKE_PATH_ESCAPE");
  });

  it("enforces allowed path prefixes", () => {
    const prefixes = ["/v1/users/", "/v1/orders/"];
    expect(resolveRequestUrl(base, "users/1", prefixes).pathname).toBe("/v1/users/1");
    expect(resolveRequestUrl(base, "orders", prefixes).pathname).toBe("/v1/orders");
    expectCode(() => resolveRequestUrl(base, "invoices/1", prefixes), "RAKE_PATH_ESCAPE");
  });

  it("validates redirects against the same origin and path", () => {
    expect(
      resolveRedirectUrl("2", new URL("https://api.example.test/v1/users/1"), base, []).href,
    ).toBe("https://api.example.test/v1/users/2");
    expect(
      resolveRedirectUrl(
        "https://api.example.test/v1/orders",
        new URL("https://api.example.test/v1/users/1"),
        base,
        [],
      ).pathname,
    ).toBe("/v1/orders");
    expectCode(
      () =>
        resolveRedirectUrl(
          "https://evil.test/x",
          new URL("https://api.example.test/v1/users/1"),
          base,
          [],
        ),
      "RAKE_PATH_ESCAPE",
    );
    expectCode(
      () =>
        resolveRedirectUrl("/outside", new URL("https://api.example.test/v1/users/1"), base, []),
      "RAKE_PATH_ESCAPE",
    );
    expectCode(
      () =>
        resolveRedirectUrl(
          "javascript:alert(1)",
          new URL("https://api.example.test/v1/users/1"),
          base,
          [],
        ),
      "RAKE_PATH_ESCAPE",
    );
    expectCode(
      () => resolveRedirectUrl("", new URL("https://api.example.test/v1/users/1"), base, []),
      "RAKE_OPERATION_FAILED",
    );
  });

  it("parses RFC 5988 Link headers", () => {
    expect(parseLinkNext('<https://api.example.test/v1/users?page=2>; rel="next"')).toBe(
      "https://api.example.test/v1/users?page=2",
    );
    expect(
      parseLinkNext(
        '<https://api.example.test/v1/users?page=1>; rel="prev", <https://api.example.test/v1/users?page=3>; rel="next"',
      ),
    ).toBe("https://api.example.test/v1/users?page=3");
    expect(parseLinkNext('<https://api.example.test/v1/users?page=1>; rel="prev"')).toBeUndefined();
    expect(parseLinkNext(undefined)).toBeUndefined();
    expect(parseLinkNext("not a link")).toBeUndefined();
  });

  it("reads nested JSON paths safely", () => {
    const value = { data: [{ id: 1 }, { id: 2 }], meta: { next: "x", nil: null } };
    expect(getJsonPath(value, undefined)).toBe(value);
    expect(getJsonPath(value, "data.1.id")).toBe(2);
    expect(getJsonPath(value, "meta.next")).toBe("x");
    expect(getJsonPath(value, "meta.nil")).toBeNull();
    expect(getJsonPath(value, "meta.missing")).toBeUndefined();
    expect(getJsonPath(value, "data.9.id")).toBeUndefined();
    expect(getJsonPath(value, "data.x.id")).toBeUndefined();
    expect(getJsonPath(value, "meta..next")).toBeUndefined();
    expect(getJsonPath({}, "__proto__")).toBeUndefined();
  });
});
