import { RakeError } from "@rake/connector-sdk";
import { describe, expect, it } from "vitest";
import { postgresConfigSchema, postgresConfigValidator } from "../src/config.js";

function base(): Record<string, unknown> {
  return { host: "db.example.test", database: "app", user: "rake" };
}

describe("PostgreSQL configuration", () => {
  it("applies safe defaults", () => {
    const config = postgresConfigValidator.parse(base());
    expect(config.port).toBe(5432);
    expect(config.ssl).toBe(false);
    expect(config.sslRejectUnauthorized).toBe(true);
    expect(config.maxConnections).toBe(4);
    expect(config.connectionTimeoutMs).toBe(10_000);
    expect(config.idleTimeoutMs).toBe(30_000);
    expect(config.statementTimeoutMs).toBe(30_000);
    expect(config.batchSize).toBe(256);
    expect(config.maxRows).toBe(100_000);
    expect(config.maxExecuteRows).toBe(10_000);
    expect(config.applicationName).toBe("rake-runtime");
    expect(config.password).toBeUndefined();
    expect(config.passwordSecret).toBeUndefined();
  });

  it("accepts an inline password or a secret reference", () => {
    expect(postgresConfigValidator.parse({ ...base(), password: "hunter2" }).password).toBe(
      "hunter2",
    );
    expect(
      postgresConfigValidator.parse({ ...base(), passwordSecret: "pg/password" }).passwordSecret,
    ).toBe("pg/password");
  });

  it("rejects configuring both password forms", () => {
    expect(() =>
      postgresConfigValidator.parse({
        ...base(),
        password: "hunter2",
        passwordSecret: "pg/password",
      }),
    ).toThrow(RakeError);
  });

  it("rejects disabling certificate verification without TLS", () => {
    expect(() =>
      postgresConfigValidator.parse({ ...base(), sslRejectUnauthorized: false }),
    ).toThrow(RakeError);
    expect(() =>
      postgresConfigValidator.parse({
        ...base(),
        ssl: true,
        sslRejectUnauthorized: false,
      }),
    ).not.toThrow();
  });

  it("rejects missing required fields", () => {
    expect(() => postgresConfigValidator.parse({ database: "app", user: "rake" })).toThrow(
      RakeError,
    );
    expect(() => postgresConfigValidator.parse({ host: "db", user: "rake" })).toThrow(RakeError);
    expect(() => postgresConfigValidator.parse({ host: "db", database: "app" })).toThrow(RakeError);
  });

  it("rejects out-of-range and unknown settings", () => {
    expect(() => postgresConfigValidator.parse({ ...base(), port: 0 })).toThrow(RakeError);
    expect(() => postgresConfigValidator.parse({ ...base(), port: 70_000 })).toThrow(RakeError);
    expect(() => postgresConfigValidator.parse({ ...base(), maxConnections: 51 })).toThrow(
      RakeError,
    );
    expect(() => postgresConfigValidator.parse({ ...base(), unknown: true })).toThrow(RakeError);
  });

  it("reports configuration issues structurally", () => {
    try {
      postgresConfigValidator.parse({ ...base(), port: 0 });
      throw new Error("expected rejection");
    } catch (error) {
      expect(error).toBeInstanceOf(RakeError);
      const issues = (error as RakeError).context.issues as readonly { path: string }[];
      expect(issues.some((issue) => issue.path === "port")).toBe(true);
    }
  });

  it("exposes a JSON schema for discovery", () => {
    const schema = postgresConfigValidator.toJsonSchema();
    expect(schema.type).toBe("object");
    expect(schema.properties).toBeDefined();
  });

  it("exports the underlying schema", () => {
    expect(postgresConfigSchema.safeParse(base()).success).toBe(true);
  });
});
