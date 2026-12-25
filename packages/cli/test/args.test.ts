import { describe, expect, it } from "vitest";
import {
  getBoolean,
  getList,
  getString,
  parseOptions,
  parsePositiveInteger,
  UsageError,
} from "../src/args.js";

describe("parseOptions", () => {
  it("parses booleans, repeated lists, and equals values", () => {
    const parsed = parseOptions(["--json", "--dataset=a", "--dataset", "b", "positional"], {
      json: "boolean",
      dataset: "list",
    });
    expect(getBoolean(parsed.flags, "json")).toBe(true);
    expect(getList(parsed.flags, "dataset")).toEqual(["a", "b"]);
    expect(parsed.positionals).toEqual(["positional"]);
  });

  it("rejects unknown options", () => {
    expect(() => parseOptions(["--nope"], {})).toThrow(UsageError);
  });

  it("rejects a repeated scalar", () => {
    expect(() => parseOptions(["--x", "1", "--x", "2"], { x: "string" })).toThrow(UsageError);
  });

  it("rejects a missing value", () => {
    expect(() => parseOptions(["--x"], { x: "string" })).toThrow(UsageError);
    expect(() => parseOptions(["--x", "--json"], { x: "string", json: "boolean" })).toThrow(
      UsageError,
    );
  });

  it("rejects a value on a boolean", () => {
    expect(() => parseOptions(["--json=true"], { json: "boolean" })).toThrow(UsageError);
  });

  it("treats -- as the end of flags", () => {
    const parsed = parseOptions(["--", "--json"], { json: "boolean" });
    expect(parsed.positionals).toEqual(["--json"]);
  });

  it("requires scalar accessors to match the stored kind", () => {
    const parsed = parseOptions(["--x", "1"], { x: "string" });
    expect(getString(parsed.flags, "x")).toBe("1");
    expect(() => getList(parsed.flags, "x")).toThrow(UsageError);
  });
});

describe("parsePositiveInteger", () => {
  it("returns undefined for an absent option", () => {
    expect(parsePositiveInteger(undefined, "n", 1, 10)).toBeUndefined();
  });

  it("accepts an in-range integer", () => {
    expect(parsePositiveInteger("7", "n", 1, 10)).toBe(7);
  });

  it("rejects non-integers and out-of-range values", () => {
    expect(() => parsePositiveInteger("1.5", "n", 1, 10)).toThrow(UsageError);
    expect(() => parsePositiveInteger("-1", "n", 1, 10)).toThrow(UsageError);
    expect(() => parsePositiveInteger("11", "n", 1, 10)).toThrow(UsageError);
  });
});
