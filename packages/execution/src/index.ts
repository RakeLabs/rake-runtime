/**
 * @rake/execution
 *
 * One cancellable execution contract with two implemented providers:
 *
 * - **embedded** runs registered handlers in the current process.
 * - **isolated** runs one operator-provided worker per execution over a strict
 *   NDJSON protocol, giving process and failure separation (not a hardened
 *   security sandbox).
 *
 * A self-hosted remote worker is designed in the execution model docs but is
 * **not implemented** here.
 */

export {
  createEmbeddedExecutionProvider,
  type EmbeddedExecutionProviderOptions,
} from "./embedded.js";
export {
  createIsolatedExecutionProvider,
  type IsolatedExecutionProviderOptions,
} from "./isolated.js";
export {
  encodeWorkerInput,
  isExecutionProtocolCompatible,
  parseWorkerInput,
  parseWorkerOutput,
  type WorkerInput,
  type WorkerOutput,
  workerInputSchema,
  workerOutputSchema,
} from "./protocol.js";
export {
  DEFAULT_MAX_RESULT_ITEMS,
  deserializeExecutionError,
  serializeExecutionError,
} from "./run.js";
export type {
  ExecutionCancelReason,
  ExecutionEvent,
  ExecutionHandler,
  ExecutionHandlerContext,
  ExecutionHandlerDefinition,
  ExecutionMode,
  ExecutionOptions,
  ExecutionProvider,
  ExecutionRequest,
  ExecutionResult,
} from "./types.js";
export { EXECUTION_PROTOCOL_VERSION } from "./types.js";
