import { describe, expect, it } from "vitest";
import { assertRakeError, isRakeError, RakeError, toRakeError } from "../src/index.js";

describe("RakeError", () => {
  it("exposes a stable code and redacted context", () => {
    const error = new RakeError("RAKE_CONFIG_INVALID", "bad config", {
      context: { password: "hunter2", path: "/tmp" },
    });
    expect(error.code).toBe("RAKE_CONFIG_INVALID");
    expect(error.message).toBe("bad config");
    expect(error.context).toEqual({ password: "[REDACTED]", path: "/tmp" });
  });

  it("serializes to a stable shape", () => {
    const error = new RakeError("RAKE_TIMEOUT", "timed out", { context: { timeoutMs: 10 } });
    expect(error.toJSON()).toEqual({
      name: "RakeError",
      code: "RAKE_TIMEOUT",
      message: "timed out",
      context: { timeoutMs: 10 },
    });
  });

  it("preserves the underlying cause", () => {
    const cause = new Error("root cause");
    const error = new RakeError("RAKE_OPERATION_FAILED", "wrapped", { cause });
    expect(error.cause).toBe(cause);
  });

  it("is detectable with isRakeError", () => {
    expect(isRakeError(new RakeError("RAKE_ABORTED", "aborted"))).toBe(true);
    expect(isRakeError(new Error("plain"))).toBe(false);
  });
});

describe("toRakeError", () => {
  it("passes RakeErrors through unchanged", () => {
    const original = new RakeError("RAKE_TIMEOUT", "timed out");
    expect(toRakeError(original, "RAKE_OPERATION_FAILED", "fallback")).toBe(original);
  });

  it("wraps unknown errors with the fallback code", () => {
    const error = toRakeError(new Error("boom"), "RAKE_OPERATION_FAILED", "operation failed");
    expect(error.code).toBe("RAKE_OPERATION_FAILED");
    expect(error.message).toBe("operation failed");
    expect(error.cause).toBeInstanceOf(Error);
  });
});

describe("assertRakeError", () => {
  it("narrows RakeErrors", () => {
    const value: unknown = new RakeError("RAKE_ABORTED", "aborted");
    assertRakeError(value);
    expect(value.code).toBe("RAKE_ABORTED");
  });

  it("throws for non-RakeErrors", () => {
    expect(() => {
      assertRakeError(new Error("plain"));
    }).toThrow();
  });
});
