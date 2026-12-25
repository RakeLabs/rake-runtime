import { describe, expect, it } from "vitest";
import { hasCapability, isKnownCapability, missingCapabilities } from "../src/index.js";

describe("capabilities", () => {
  it("detects declared capabilities", () => {
    expect(hasCapability(["storage.list", "storage.read"], "storage.read")).toBe(true);
    expect(hasCapability(["storage.list"], "storage.write")).toBe(false);
  });

  it("reports the missing subset", () => {
    expect(
      missingCapabilities(["storage.list"], ["storage.list", "storage.write", "storage.delete"]),
    ).toEqual(["storage.write", "storage.delete"]);
  });

  it("recognizes known capability ids", () => {
    expect(isKnownCapability("storage.read")).toBe(true);
    expect(isKnownCapability("custom.thing")).toBe(false);
  });
});
