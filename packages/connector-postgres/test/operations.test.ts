import { RakeError } from "@rake/connector-sdk";
import { describe, expect, it } from "vitest";
import {
  executeInputSchema,
  MAX_TRANSACTION_STATEMENTS,
  parseInput,
  parseSchemaRow,
  queryInputSchema,
  schemaInputSchema,
  transactionInputSchema,
} from "../src/operations.js";
import { expectCode } from "./helpers.js";

describe("PostgreSQL operation inputs", () => {
  it("accepts bound scalar, date, and binary parameters", () => {
    const parsed = queryInputSchema.parse({
      sql: "SELECT * FROM t WHERE a = $1 AND b = $2 AND c = $3",
      params: [
        null,
        true,
        42,
        7n,
        "value",
        new Date("2026-01-01T00:00:00Z"),
        new Uint8Array([1, 2]),
      ],
    });
    expect(parsed.params).toHaveLength(7);
    expect(parsed.maxRows).toBeUndefined();
  });

  it("defaults params to an empty array", () => {
    expect(executeInputSchema.parse({ sql: "DELETE FROM t" }).params).toEqual([]);
  });

  it("rejects non-finite numbers", () => {
    expect(() => queryInputSchema.parse({ sql: "SELECT 1", params: [Number.NaN] })).toThrow();
    expect(() =>
      queryInputSchema.parse({ sql: "SELECT 1", params: [Number.POSITIVE_INFINITY] }),
    ).toThrow();
  });

  it("rejects blank SQL and unknown properties", () => {
    expect(() => queryInputSchema.parse({ sql: "   " })).toThrow();
    expect(() => queryInputSchema.parse({ sql: "SELECT 1", extra: true })).toThrow();
    expect(() => queryInputSchema.parse({ sql: "SELECT 1", params: [{}] })).toThrow();
  });

  it("bounds per-call maxRows", () => {
    expect(queryInputSchema.parse({ sql: "SELECT 1", maxRows: 1 }).maxRows).toBe(1);
    expect(() => queryInputSchema.parse({ sql: "SELECT 1", maxRows: 0 })).toThrow();
    expect(() => queryInputSchema.parse({ sql: "SELECT 1", maxRows: 10_000_001 })).toThrow();
  });

  it("applies transaction defaults and validates isolation levels", () => {
    const parsed = transactionInputSchema.parse({
      statements: [{ sql: "INSERT INTO t VALUES ($1)", params: [1] }],
    });
    expect(parsed.readOnly).toBe(false);
    expect(parsed.isolationLevel).toBeUndefined();

    expect(
      transactionInputSchema.parse({
        statements: [{ sql: "SELECT 1" }],
        isolationLevel: "serializable",
        readOnly: true,
      }).isolationLevel,
    ).toBe("serializable");
    expect(() =>
      transactionInputSchema.parse({
        statements: [{ sql: "SELECT 1" }],
        isolationLevel: "chaos",
      }),
    ).toThrow();
  });

  it("requires at least one and at most the maximum number of statements", () => {
    expect(() => transactionInputSchema.parse({ statements: [] })).toThrow();
    const statements = Array.from({ length: MAX_TRANSACTION_STATEMENTS + 1 }, () => ({
      sql: "SELECT 1",
    }));
    expect(() => transactionInputSchema.parse({ statements })).toThrow();
  });

  it("defaults schema to public and accepts a bounded relation filter", () => {
    expect(schemaInputSchema.parse({})).toEqual({ schema: "public" });
    expect(schemaInputSchema.parse({ schema: "app", table: "orders" })).toEqual({
      schema: "app",
      table: "orders",
    });
    expect(() => schemaInputSchema.parse({ schema: "" })).toThrow();
    expect(() => schemaInputSchema.parse({ schema: "x".repeat(64) })).toThrow();
    expect(() => schemaInputSchema.parse({ schema: "app", extra: true })).toThrow();
  });

  it("validates pg_catalog rows for schema introspection", async () => {
    const row = {
      schema_name: "public",
      table_name: "orders",
      relation_kind: "r",
      column_name: "id",
      data_type: "integer",
      is_nullable: false,
      ordinal_position: 1,
      column_default: "nextval('orders_id_seq'::regclass)",
    };
    expect(parseSchemaRow(row)).toEqual(row);
    await expectCode(
      async () => parseSchemaRow({ ...row, relation_kind: "x" }),
      "RAKE_OPERATION_FAILED",
    );
    await expectCode(
      async () => parseSchemaRow({ ...row, ordinal_position: "1" }),
      "RAKE_OPERATION_FAILED",
    );
  });

  it("wraps schema failures in a RakeError with issue paths", async () => {
    await expectCode(
      async () => parseInput(queryInputSchema, { sql: "", params: [{}] }, "query"),
      "RAKE_INVALID_INPUT",
    );
    try {
      parseInput(queryInputSchema, { sql: "", params: [{}] }, "query");
    } catch (error) {
      expect(error).toBeInstanceOf(RakeError);
      const issues = (error as RakeError).context.issues as readonly { path: string }[];
      expect(issues.some((issue) => issue.path === "sql")).toBe(true);
      expect(issues.some((issue) => issue.path.startsWith("params"))).toBe(true);
      expect((error as RakeError).context.operation).toBe("query");
    }
  });
});
