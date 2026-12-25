/**
 * @rake/flow
 *
 * Composable streaming transforms over `AsyncIterable`: `map`, `filter`,
 * `flatMap`, `validate`, `batch`, pipeline composition, and bounded sink
 * writing. Stages are lazy and cancellable, and never buffer more than their
 * documented bound.
 */

export {
  batch,
  filter,
  flatMap,
  map,
  MAX_BATCH_SIZE,
  MAX_CONCURRENCY,
  pipeline,
  validate,
} from "./operators.js";
export { writeToSink } from "./sink.js";
export type {
  Flow,
  FlowErrorPolicy,
  FlowOptions,
  FlowSink,
  FlowStage,
  MapOptions,
  TransformOptions,
  ValidateOptions,
} from "./types.js";
