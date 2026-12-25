import { RakeError } from "@rake/connector-sdk";
import { describe, expect, it } from "vitest";
import {
  isAbsoluteRemotePath,
  isWithinRemoteRoot,
  resolveRemotePath,
  toRemoteRelativePath,
} from "../src/paths.js";

function expectRakeError(run: () => unknown, code: string): RakeError {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(RakeError);
    const rakeError = error as RakeError;
    expect(rakeError.code).toBe(code);
    return rakeError;
  }
  throw new Error(`Expected ${code}`);
}

describe("isWithinRemoteRoot", () => {
  it("accepts the root and descendants", () => {
    expect(isWithinRemoteRoot("/export", "/export")).toBe(true);
    expect(isWithinRemoteRoot("/export", "/export/reports/q1.csv")).toBe(true);
  });

  it("rejects siblings and prefixes that merely share a name", () => {
    expect(isWithinRemoteRoot("/export", "/export2/file")).toBe(false);
    expect(isWithinRemoteRoot("/export", "/etc/passwd")).toBe(false);
    expect(isWithinRemoteRoot("/export", "/")).toBe(false);
  });
});

describe("resolveRemotePath", () => {
  it("resolves relative paths against the root", () => {
    expect(resolveRemotePath("/export", ".")).toBe("/export");
    expect(resolveRemotePath("/export", "reports/q1.csv")).toBe("/export/reports/q1.csv");
  });

  it("accepts absolute paths inside the root", () => {
    expect(resolveRemotePath("/export", "/export/reports")).toBe("/export/reports");
  });

  it("rejects traversal", () => {
    expectRakeError(() => resolveRemotePath("/export", "../etc/passwd"), "RAKE_PATH_ESCAPE");
    expectRakeError(() => resolveRemotePath("/export", "reports/../../etc"), "RAKE_PATH_ESCAPE");
    expectRakeError(() => resolveRemotePath("/export", "/etc/passwd"), "RAKE_PATH_ESCAPE");
  });

  it("rejects null bytes", () => {
    expectRakeError(() => resolveRemotePath("/export", "a\0b"), "RAKE_PATH_ESCAPE");
  });
});

describe("toRemoteRelativePath", () => {
  it("returns POSIX-relative paths and '.' for the root", () => {
    expect(toRemoteRelativePath("/export", "/export")).toBe(".");
    expect(toRemoteRelativePath("/export", "/export/reports/q1.csv")).toBe("reports/q1.csv");
  });
});

describe("isAbsoluteRemotePath", () => {
  it("accepts POSIX absolute paths only", () => {
    expect(isAbsoluteRemotePath("/export")).toBe(true);
    expect(isAbsoluteRemotePath("export")).toBe(false);
    expect(isAbsoluteRemotePath("C:\\export")).toBe(false);
    expect(isAbsoluteRemotePath("/export\0")).toBe(false);
  });
});
