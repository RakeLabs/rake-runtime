/**
 * Synthetic isolated-worker fixture for execution tests.
 *
 * It speaks the newline-delimited JSON execution protocol directly, without
 * importing package source. Operations exist only to exercise success,
 * streaming, failure, cancellation, crash, and protocol-violation paths.
 */

import { createInterface } from "node:readline";

const protocolVersion = process.env.RAKE_TEST_PROTOCOL_VERSION ?? "1.0.0";

/** Writes exactly one NDJSON message to stdout. */
function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

let slowTimer = null;
let runId = null;

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });

lines.on("line", (line) => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  if (message === null || typeof message !== "object") {
    return;
  }

  switch (message.type) {
    case "run":
      handleRun(message);
      break;
    case "cancel":
      if (message.executionId === runId) {
        if (slowTimer !== null) {
          clearInterval(slowTimer);
          slowTimer = null;
        }
        runId = null;
        send({ type: "cancelled", executionId: message.executionId });
      }
      break;
    case "ping":
      send({ type: "pong", executionId: message.executionId, at: Date.now() });
      break;
    case "shutdown":
      lines.close();
      process.exit(0);
      break;
    default:
      break;
  }
});

function handleRun(message) {
  runId = message.executionId;
  const executionId = message.executionId;
  send({ type: "started", executionId });

  switch (message.operation) {
    case "echo":
      send({ type: "completed", executionId, value: message.input });
      break;
    case "unary":
      send({
        type: "completed",
        executionId,
        value: { doubled: Number(message.input) * 2 },
      });
      break;
    case "progress":
      send({ type: "progress", executionId, completed: 1, total: 2 });
      send({ type: "item", executionId, value: "a" });
      send({ type: "progress", executionId, completed: 2, total: 2 });
      send({ type: "item", executionId, value: "b" });
      send({ type: "completed", executionId });
      break;
    case "many": {
      const count = Number(message.input?.count ?? 0);
      for (let index = 0; index < count; index += 1) {
        send({ type: "item", executionId, value: index });
      }
      send({ type: "completed", executionId });
      break;
    }
    case "echoStream": {
      const values = Array.isArray(message.input?.values) ? message.input.values : [];
      for (const value of values) {
        send({ type: "item", executionId, value });
      }
      send({ type: "completed", executionId });
      break;
    }
    case "fail":
      send({
        type: "failed",
        executionId,
        error: {
          name: "RakeError",
          code: "RAKE_EXECUTION_FAILED",
          message: "worker failed on purpose",
          context: { operation: message.operation },
        },
      });
      break;
    case "crash":
      process.stderr.write("secret: worker crashed with token abc123\n", () => {
        process.exit(3);
      });
      break;
    case "slow":
      slowTimer = setInterval(() => undefined, 1_000);
      break;
    case "violate":
      process.stdout.write("this line is not json\n");
      break;
    case "oversized":
      send({ type: "completed", executionId, value: "x".repeat(64 * 1024) });
      break;
    default:
      send({
        type: "failed",
        executionId,
        error: {
          name: "RakeError",
          code: "RAKE_OPERATION_UNSUPPORTED",
          message: `unknown worker operation "${String(message.operation)}"`,
          context: {},
        },
      });
      break;
  }
}

send({ type: "ready", protocolVersion });
