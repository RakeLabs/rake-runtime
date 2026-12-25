import { describe, expect, it } from "vitest";
import {
  isSensitiveKey,
  REDACTED,
  redact,
  redactFields,
  redactUrlCredentials,
} from "../src/index.js";

describe("isSensitiveKey", () => {
  it("flags credential-shaped keys", () => {
    for (const key of ["password", "apiKey", "api_key", "privateKey", "token", "authorization"]) {
      expect(isSensitiveKey(key)).toBe(true);
    }
  });

  it("does not flag ordinary keys", () => {
    for (const key of ["path", "name", "size", "root"]) {
      expect(isSensitiveKey(key)).toBe(false);
    }
  });
});

describe("redactUrlCredentials", () => {
  it("strips user:password from URLs", () => {
    expect(redactUrlCredentials("postgres://user:secret@db.example.com/app")).toBe(
      `postgres://${REDACTED}@db.example.com/app`,
    );
  });

  it("leaves credential-free URLs alone", () => {
    expect(redactUrlCredentials("https://example.com/path")).toBe("https://example.com/path");
  });
});

describe("redact", () => {
  it("redacts sensitive keys recursively", () => {
    const input = {
      host: "example.com",
      password: "hunter2",
      nested: { token: "abc", port: 5432 },
      list: [{ apiKey: "k" }, { safe: true }],
    };
    expect(redact(input)).toEqual({
      host: "example.com",
      password: REDACTED,
      nested: { token: REDACTED, port: 5432 },
      list: [{ apiKey: REDACTED }, { safe: true }],
    });
  });

  it("redacts credentials embedded in string values", () => {
    expect(redact({ connection: "mysql://root:pass@localhost/db" })).toEqual({
      connection: `mysql://${REDACTED}@localhost/db`,
    });
  });

  it("handles cycles without recursing forever", () => {
    const node: Record<string, unknown> = { name: "node" };
    node.self = node;
    expect(redact(node)).toEqual({ name: "node", self: "[Circular]" });
  });

  it("flattens errors to name, message and code", () => {
    const error = Object.assign(new Error("failed to connect to postgres://u:p@host/db"), {
      name: "ConnectorError",
      code: "E_CONNECT",
    });
    expect(redact({ error })).toEqual({
      error: {
        name: "ConnectorError",
        message: `failed to connect to postgres://${REDACTED}@host/db`,
        code: "E_CONNECT",
      },
    });
  });

  it("returns an empty object for undefined fields", () => {
    expect(redactFields(undefined)).toEqual({});
  });
});
