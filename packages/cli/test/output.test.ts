import { describe, expect, it } from "vitest";
import { describeFailure } from "../src/output.js";
import { UsageError } from "../src/args.js";
import { RakeError } from "@rake/connector-sdk";
import { toJsonSafe, toJsonText } from "../src/output.js";

describe("toJsonSafe", () => {
  it("converts bigints to strings and bytes to base64", () => {
    expect(toJsonSafe({ n: 1n, bytes: new Uint8Array([1, 2, 3]) })).toEqual({
      n: "1",
      bytes: { type: "bytes", base64: "AQID" },
    });
  });

  it("converts dates, non-finite numbers, and undefined", () => {
    expect(
      toJsonSafe({
        date: new Date("2026-01-01T00:00:00.000Z"),
        infinite: Number.POSITIVE_INFINITY,
        missing: undefined,
      }),
    ).toEqual({ date: "2026-01-01T00:00:00.000Z", infinite: null, missing: null });
  });

  it("marks circular references instead of recursing forever", () => {
    const value: Record<string, unknown> = { name: "root" };
    value.self = value;
    expect(toJsonSafe(value)).toEqual({ name: "root", self: "[Circular]" });
  });
});

describe("toJsonText", () => {
  it("pretty-prints when asked", () => {
    expect(toJsonText({ a: 1 }, true)).toBe('{\n  "a": 1\n}');
    expect(toJsonText({ a: 1 })).toBe('{"a":1}');
  });
});

describe("describeFailure", () => {
  it("maps usage errors to exit code 2", () => {
    const failure = describeFailure(new UsageError("bad usage"));
    expect(failure.exitCode).toBe(2);
    expect(failure.payload).toEqual({ code: "CLI_USAGE_ERROR", message: "bad usage" });
  });

  it("maps Rake errors to exit code 1 with context", () => {
    const failure = describeFailure(
      new RakeError("RAKE_SOURCE_NOT_FOUND", "Unknown source", { context: { source: "x" } }),
    );
    expect(failure.exitCode).toBe(1);
    expect(failure.payload).toMatchObject({
      code: "RAKE_SOURCE_NOT_FOUND",
      message: "Unknown source",
      context: { source: "x" },
    });
  });

  it("hides unexpected errors behind a stable internal code", () => {
    const failure = describeFailure(new Error("secret detail"));
    expect(failure.exitCode).toBe(1);
    expect(failure.payload).toEqual({
      code: "CLI_INTERNAL_ERROR",
      message: "Unexpected CLI failure",
    });
  });
});
