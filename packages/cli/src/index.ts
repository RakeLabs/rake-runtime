/**
 * @rake/cli
 *
 * The Rake command-line interface. Built-in commands only; connector packages
 * come from a compiled-in allow-list.
 */

export { CLI_VERSION, runCli, type RunCliOptions } from "./cli.js";
export {
  BUILT_IN_CONNECTORS,
  type ConnectorRegistry,
} from "./registry.js";
export {
  type CliConfig,
  type CliSourceConfig,
  cliConfigSchema,
  createEnvSecretAccessor,
  loadConfig,
  MAX_CONFIG_BYTES,
  parseCliConfig,
  prepareConfig,
  type PreparedConfig,
  readConfigFile,
  resolveConfigPath,
} from "./config.js";
export {
  createProcessIo,
  MAX_INPUT_BYTES,
  type CliIo,
  type JsonInputSource,
  jsonInputSource,
  readJsonInput,
  readTextFile,
} from "./io.js";
export { type CliFailure, describeFailure, type ErrorPayload, toJsonSafe } from "./output.js";
