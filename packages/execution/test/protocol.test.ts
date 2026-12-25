import { RakeError } from "@rake/connector-sdk";
import { describe, expect, it } from "vitest";
import {
  encodeWorkerInput,
  isExecutionProtocolCompatible,
  parseWorkerInput,
  parseWorkerOutput,
} from "../src/index.js";

function parseError(run: () => unknown): RakeError {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(RakeError);
    return error as RakeError;
  }
  throw new Error("expected the parser to throw");
}

describe("execution protocol", () => {
  it("parses every host message type", () => {
    const run = parseWorkerInput(
      JSON.stringify({
        type: "run",
        protocolVersion: "1.0.0",
        executionId: "exec-1",
        operation: "echo",
        input: { value: 1 },
        deadline: 1_000,
        limits: { maxRecords: 10, maxConcurrency: 2 },
      }),
    );
    expect(run.type).toBe("run");

    expect(parseWorkerInput(JSON.stringify({ type: "cancel", executionId: "exec-1" })).type).toBe(
      "cancel",
    );
    expect(parseWorkerInput(JSON.stringify({ type: "ping" })).type).toBe("ping");
    expect(parseWorkerInput(JSON.stringify({ type: "shutdown" })).type).toBe("shutdown");
  });

  it("rejects unknown, extra, and malformed host messages", () => {
    expect(parseError(() => parseWorkerInput(JSON.stringify({ type: "explode" }))).code).toBe(
      "RAKE_PROTOCOL_INVALID",
    );
    expect(
      parseError(() => parseWorkerInput(JSON.stringify({ type: "shutdown", extra: true }))).code,
    ).toBe("RAKE_PROTOCOL_INVALID");
    expect(
      parseError(() =>
        parseWorkerInput(
          JSON.stringify({
            type: "run",
            protocolVersion: "1.0.0",
            executionId: "exec-1",
            operation: "9 bad operation",
          }),
        ),
      ).code,
    ).toBe("RAKE_PROTOCOL_INVALID");
    expect(parseError(() => parseWorkerInput("not json")).code).toBe("RAKE_PROTOCOL_INVALID");
    expect(
      parseError(() =>
        parseWorkerInput(
          JSON.stringify({
            type: "run",
            protocolVersion: "1.0.0",
            executionId: "exec-1",
            operation: "echo",
            limits: { maxConcurrency: -1 },
          }),
        ),
      ).code,
    ).toBe("RAKE_PROTOCOL_INVALID");
  });

  it("parses every worker output type", () => {
    expect(
      parseWorkerOutput(JSON.stringify({ type: "ready", protocolVersion: "1.0.0" })).type,
    ).toBe("ready");
    expect(parseWorkerOutput(JSON.stringify({ type: "started", executionId: "e" })).type).toBe(
      "started",
    );
    expect(
      parseWorkerOutput(
        JSON.stringify({ type: "progress", executionId: "e", completed: 1, total: 3 }),
      ).type,
    ).toBe("progress");
    expect(
      parseWorkerOutput(JSON.stringify({ type: "item", executionId: "e", value: 1 })).type,
    ).toBe("item");
    expect(parseWorkerOutput(JSON.stringify({ type: "completed", executionId: "e" })).type).toBe(
      "completed",
    );
    expect(
      parseWorkerOutput(
        JSON.stringify({
          type: "failed",
          executionId: "e",
          error: {
            name: "RakeError",
            code: "RAKE_EXECUTION_FAILED",
            message: "boom",
            context: {},
          },
        }),
      ).type,
    ).toBe("failed");
    expect(parseWorkerOutput(JSON.stringify({ type: "cancelled", executionId: "e" })).type).toBe(
      "cancelled",
    );
    expect(parseWorkerOutput(JSON.stringify({ type: "pong", executionId: "e", at: 5 })).type).toBe(
      "pong",
    );
  });

  it("rejects unknown worker fields, bad progress, and unknown error codes", () => {
    expect(
      parseError(() =>
        parseWorkerOutput(JSON.stringify({ type: "cancelled", executionId: "e", extra: 1 })),
      ).code,
    ).toBe("RAKE_PROTOCOL_INVALID");
    expect(
      parseError(() =>
        parseWorkerOutput(JSON.stringify({ type: "progress", executionId: "e", completed: -1 })),
      ).code,
    ).toBe("RAKE_PROTOCOL_INVALID");
    expect(
      parseError(() =>
        parseWorkerOutput(
          JSON.stringify({
            type: "failed",
            executionId: "e",
            error: { name: "RakeError", code: "NOT_A_CODE", message: "x", context: {} },
          }),
        ),
      ).code,
    ).toBe("RAKE_PROTOCOL_INVALID");
    expect(parseError(() => parseWorkerOutput("[]")).code).toBe("RAKE_PROTOCOL_INVALID");
  });

  it("encodes exactly one newline-delimited host message", () => {
    const encoded = encodeWorkerInput({
      type: "run",
      protocolVersion: "1.0.0",
      executionId: "e",
      operation: "echo",
      input: "hello",
    });
    expect(encoded.endsWith("\n")).toBe(true);
    expect(encoded.trimEnd().includes("\n")).toBe(false);
    expect(parseWorkerInput(encoded).type).toBe("run");
  });

  it("accepts same-major compatible worker versions only", () => {
    expect(isExecutionProtocolCompatible("1.0.0", "1.0.0")).toBe(true);
    expect(isExecutionProtocolCompatible("1.0.0", "1.2.0")).toBe(true);
    expect(isExecutionProtocolCompatible("1.3.0", "1.2.0")).toBe(false);
    expect(isExecutionProtocolCompatible("2.0.0", "1.0.0")).toBe(false);
    expect(isExecutionProtocolCompatible("not-a-version", "1.0.0")).toBe(false);
  });
});
