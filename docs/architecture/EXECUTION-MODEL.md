# Execution Model

Status: **embedded and isolated execution are implemented.** Remote execution is
**designed but not implemented**.

Every provider exposes the same small contract. A request names a registered
operation and carries opaque input; providers never execute code supplied by the
caller, never `eval`, and never load a module named by request input.

```ts
interface ExecutionProvider {
  readonly mode: "embedded" | "isolated" | "remote";
  readonly protocolVersion: string;
  execute(request: ExecutionRequest, options?: ExecutionOptions): Promise<ExecutionResult>;
  stream(request: ExecutionRequest, options?: ExecutionOptions): AsyncIterable<ExecutionEvent>;
  close(): Promise<void>;
}
```

`ExecutionEvent` is `started`, `progress`, `item`, `completed`, `failed`, or
`cancelled`. `execute` collects streamed items under `maxResultItems` (10,000 by
default) and returns `{ status: "completed", value, items, itemCount, durationMs }`.
`stream` yields a terminal event and then throws for `failed` or `cancelled`, so
callers cannot mistake an incomplete run for success.

## Embedded (implemented)

`createEmbeddedExecutionProvider({ handlers })` runs registered handlers in the
application process.

- Handlers are an explicit `Record<string, { streaming, handler }>`; nothing is
  resolved dynamically.
- `streaming: false` handlers return one value. `streaming: true` handlers return
  an `AsyncIterable` of items.
- Per-run `AbortSignal`, absolute `deadline`, and `timeoutMs` are combined into
  one cancellation signal. A unary handler that ignores the signal is still
  raced against it by `execute`, which rejects with `RAKE_TIMEOUT` or
  `RAKE_ABORTED`.
- Progress is best-effort: a small bounded buffer (64 events) is drained around
  items and before completion. New progress is dropped rather than buffered
  without bound; item and terminal events are never dropped.
- `close()` is idempotent, aborts every active handle, and makes later calls fail
  with `RAKE_RUNTIME_CLOSED`.
- Cancellation of a streaming handler is cooperative: the handler must observe
  `context.signal` to stop promptly.
- Errors are normalized to `RakeError`; item values are never copied into error
  context.

Embedded execution is the default. It has no process boundary and no additional
security property beyond the application's own permissions.

## Isolated (implemented)

`createIsolatedExecutionProvider(...)` starts **one operator-supplied child
process per execution** and speaks newline-delimited JSON over stdio.

Host options include `workerPath` (absolute), `workerArgs`, `cwd`, `env`,
`startupTimeoutMs`, `defaultTimeoutMs`, `cancelGraceMs`, `shutdownTimeoutMs`,
`maxMessageBytes` (1 MiB default), and `maxResultItems`.

`ExecutionOptions.limits` is validated and forwarded in the `run` message. A
cooperative worker must enforce those byte/record/concurrency bounds itself; the
host still enforces message size, collected result count, startup, cancellation,
and deadline timeouts.

Lifecycle:

1. Spawn the worker with `shell: false`.
2. Require a `ready` message and negotiate `EXECUTION_PROTOCOL_VERSION = 1.0.0`
   with same-major, worker-minor ≤ host-minor compatibility.
3. Send one `run` message, then stream `progress`/`item`/`completed`/`failed`/
   `cancelled` messages until a terminal message or process exit.
4. On caller abort, deadline, or timeout, send `cancel` and escalate to `SIGKILL`
   after `cancelGraceMs`.
5. On any exit path, clear timers, remove listeners, and terminate the child; if
   it does not stop within `shutdownTimeoutMs`, send `SIGKILL`.

Protocol rules:

- Every host and worker message is parsed with a strict Zod discriminated union.
  Unknown message types, unknown fields, bad error codes, unexpected execution
  ids, duplicate `ready` messages, malformed JSON, and lines over
  `maxMessageBytes` fail with `RAKE_PROTOCOL_INVALID`.
- The host ignores worker `started` messages for event shape and computes
  `itemCount` itself.
- A worker that exits before a terminal message fails with
  `RAKE_EXECUTION_FAILED` and exposes `exitCode`/`signal` plus the number of
  stderr bytes.
- Stderr content is counted and discarded. It is never logged or copied into an
  error, so a worker cannot exfiltrate data through diagnostics.
- The provider is still usable after a failed or cancelled execution; the next
  execution starts a fresh child.

**Threat model:** a child process provides process and failure separation. It is
**not** a hardened security sandbox. A compromised worker can read the
environment, filesystem, and network available to the process. Strong isolation
of untrusted third-party code requires OS/container restrictions and explicit
operator configuration.

## Remote (designed, not implemented)

A self-hosted worker would execute operations for remote clients. It is optional
and never a Rake-operated SaaS dependency.

Before a remote provider may be called production-ready, it must have all of:

- a versioned, language-neutral protocol with explicit compatibility negotiation;
- authenticated clients and per-operation authorization;
- TLS required in deployment guidance, with no plaintext fallback;
- deadlines, cancellation, and heartbeat/status messages;
- bounded queues and backpressure for request, item, and progress streams;
- auditability of who ran which operation, when, and with what outcome;
- stable error serialization that does not leak secrets or internal paths.

`protocol.ts` defines the versioned envelope that a remote worker can reuse, but
there is no remote transport, server, client, TLS setup, authentication, or
heartbeat implementation in the current release. Documentation must not imply
otherwise.

## Non-goals

- A distributed scheduler, queue, or control plane.
- A mandatory hosted service.
- Retrying operations without an explicit idempotency contract.
- Claiming child-process isolation equals a security boundary.
