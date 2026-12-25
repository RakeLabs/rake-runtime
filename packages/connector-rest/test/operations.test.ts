import { RakeError } from "@rake/connector-sdk";
import { describe, expect, it } from "vitest";
import {
  paginateInputSchema,
  parseInput,
  requestInputSchema,
  restLimits,
} from "../src/operations.js";
import { expectCode } from "./helpers.js";

describe("REST operation inputs", () => {
  it("defaults the method to GET and query to an empty object", () => {
    const parsed = requestInputSchema.parse({ path: "users" });
    expect(parsed.method).toBe("GET");
    expect(parsed.query).toEqual({});
    expect(parsed.body).toBeUndefined();
  });

  it("accepts scalar and repeated query values", () => {
    const parsed = requestInputSchema.parse({
      path: "/users",
      query: { limit: 10, active: true, tag: ["a", "b"], search: "x" },
    });
    expect(parsed.query).toEqual({ limit: 10, active: true, tag: ["a", "b"], search: "x" });
  });

  it("accepts every supported method and a JSON body", () => {
    for (const method of ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"] as const) {
      expect(requestInputSchema.parse({ path: "x", method }).method).toBe(method);
    }
    expect(
      requestInputSchema.parse({ path: "x", method: "POST", body: { a: [1, true, null] } }).body,
    ).toEqual({ a: [1, true, null] });
  });

  it("rejects unsafe or malformed paths", () => {
    for (const path of [
      "",
      "//evil.test/x",
      "https://evil.test/x",
      "a\\b",
      "a?x=1",
      "a#fragment",
    ]) {
      expect(() => requestInputSchema.parse({ path })).toThrow();
    }
    expect(() =>
      requestInputSchema.parse({ path: "a".repeat(restLimits.maxPathLength + 1) }),
    ).toThrow();
  });

  it("rejects non-finite numbers, null, and objects in query values", () => {
    expect(() => requestInputSchema.parse({ path: "x", query: { a: Number.NaN } })).toThrow();
    expect(() =>
      requestInputSchema.parse({ path: "x", query: { a: Number.POSITIVE_INFINITY } }),
    ).toThrow();
    expect(() => requestInputSchema.parse({ path: "x", query: { a: null } })).toThrow();
    expect(() => requestInputSchema.parse({ path: "x", query: { a: { b: 1 } } })).toThrow();
  });

  it("bounds the number of query parameters and values", () => {
    const manyKeys = Object.fromEntries(
      Array.from({ length: restLimits.maxQueryEntries + 1 }, (_, index) => [`k${index}`, "v"]),
    );
    expect(() => requestInputSchema.parse({ path: "x", query: manyKeys })).toThrow();

    const tooManyValues = Array.from({ length: restLimits.maxQueryValues + 1 }, (_, index) =>
      String(index),
    );
    expect(() => requestInputSchema.parse({ path: "x", query: { tag: tooManyValues } })).toThrow();
  });

  it("rejects unknown request fields", () => {
    expect(() => requestInputSchema.parse({ path: "x", headers: {} })).toThrow();
    expect(() =>
      requestInputSchema.parse({ path: "x", method: "POST", body: {}, extra: 1 }),
    ).toThrow();
  });

  it("restricts pagination input to a path and query", () => {
    expect(paginateInputSchema.parse({ path: "users", query: { page: 2 } })).toEqual({
      path: "users",
      query: { page: 2 },
    });
    expect(() => paginateInputSchema.parse({ path: "x", method: "POST" })).toThrow();
    expect(() => paginateInputSchema.parse({ path: "x", body: {} })).toThrow();
  });

  it("wraps schema failures in a RakeError with issue paths", async () => {
    await expectCode(
      async () => parseInput(requestInputSchema, { path: "a\\b" }, "request"),
      "RAKE_INVALID_INPUT",
    );
    try {
      parseInput(requestInputSchema, { path: "a\\b" }, "request");
    } catch (error) {
      expect(error).toBeInstanceOf(RakeError);
      const issues = (error as RakeError).context.issues as readonly { path: string }[];
      expect(issues.some((issue) => issue.path === "path")).toBe(true);
      expect((error as RakeError).context.operation).toBe("request");
    }
  });
});
