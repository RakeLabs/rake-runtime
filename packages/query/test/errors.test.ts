import { describe, expect, it } from "vitest";
import { safeErrorDetail } from "../src/index.js";

describe("safeErrorDetail", () => {
  it("returns undefined when there is no usable message", () => {
    expect(safeErrorDetail(undefined)).toBeUndefined();
    expect(safeErrorDetail("")).toBeUndefined();
    expect(safeErrorDetail(new Error(" \n\t "))).toBeUndefined();
  });

  it("keeps only the first non-empty line and normalizes whitespace", () => {
    const error = new Error("\n  Engine exploded\tbadly  \n    at run (engine.js:1:1)");
    expect(safeErrorDetail(error)).toBe("Engine exploded badly");
  });

  it("bounds long details", () => {
    const detail = safeErrorDetail(new Error("x".repeat(2_000)));
    expect(detail).toBeDefined();
    expect(detail?.length).toBeLessThanOrEqual(300);
    expect(detail?.endsWith("...")).toBe(true);
  });

  it("redacts paths, URLs, and credential-like values", () => {
    const detail = safeErrorDetail(
      new Error(
        [
          'Permission Error: Cannot access file "C:/Users/private/secret.csv" or /var/lib/private/secret.txt',
          'or "\\\\server\\share\\secret.csv" via https://user:pass@example.com/data?token=abc',
          "password=hunter2 Authorization: Bearer top-secret-token api_key: abc123",
        ].join(" "),
      ),
    );
    expect(detail).toBeDefined();
    expect(detail).toContain("Permission Error");
    expect(detail).toContain("<path>");
    expect(detail).toContain("<url>");
    expect(detail).toContain("<redacted>");
    expect(detail).not.toContain("C:/Users");
    expect(detail).not.toContain("/var/lib");
    expect(detail).not.toContain("server");
    expect(detail).not.toContain("user:pass");
    expect(detail).not.toContain("hunter2");
    expect(detail).not.toContain("top-secret-token");
    expect(detail).not.toContain("abc123");
  });

  it("redacts quoted sensitive assignments", () => {
    const detail = safeErrorDetail(
      new Error("Connection failed password=\"hunter two\" token='abc def'"),
    );
    expect(detail).toBe("Connection failed password=<redacted> token=<redacted>");
  });
});
