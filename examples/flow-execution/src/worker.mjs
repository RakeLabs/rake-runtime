/**
 * Minimal isolated worker for the flow/execution example.
 *
 * It speaks the Rake NDJSON execution protocol and supports one operation:
 * `sum`, which adds an array of numbers. The host never evaluates code from
 * the request; the operation name selects a function already present here.
 */

import { createInterface } from "node:readline";

const send = (message) => {
  process.stdout.write(`${JSON.stringify(message)}\n`);
};

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });

lines.on("line", (line) => {
  const message = JSON.parse(line);

  if (message.type === "run" && message.operation === "sum") {
    send({ type: "started", executionId: message.executionId });
    const values = Array.isArray(message.input) ? message.input.map(Number) : [];
    const total = values.reduce((sum, value) => sum + value, 0);
    send({ type: "progress", executionId: message.executionId, completed: 1, total: 1 });
    send({ type: "completed", executionId: message.executionId, value: total });
    return;
  }

  if (message.type === "ping") {
    send({ type: "pong", executionId: message.executionId, at: Date.now() });
    return;
  }

  if (message.type === "shutdown") {
    lines.close();
    process.exit(0);
    return;
  }

  if (message.type === "run") {
    send({
      type: "failed",
      executionId: message.executionId,
      error: {
        name: "RakeError",
        code: "RAKE_OPERATION_UNSUPPORTED",
        message: `unknown operation "${String(message.operation)}"`,
        context: {},
      },
    });
  }
});

send({ type: "ready", protocolVersion: "1.0.0" });
