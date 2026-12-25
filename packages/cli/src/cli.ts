/**
 * CLI entry point and command dispatch.
 *
 * Commands are explicit: there is no plugin discovery and no configuration that
 * can introduce new commands or connector packages. Connector plugins are
 * loaded only from repeated `--plugin` command-line flags.
 */

import { RakeError } from "@rake/connector-sdk";
import { getString, parseOptions, UsageError, type OptionSpec } from "./args.js";
import { connectorsInspect, connectorsList } from "./commands/connectors.js";
import { configValidate } from "./commands/config.js";
import { runQuery } from "./commands/query.js";
import { runOperation } from "./commands/run.js";
import { sourcesHealth, sourcesList } from "./commands/sources.js";
import { createProcessIo, type CliIo } from "./io.js";
import { describeFailure } from "./output.js";

/** Version reported by `rake --version`. */
export const CLI_VERSION = "0.0.0";

const USAGE = `Rake Runtime CLI

Usage:
  rake connectors list [--json]
  rake connectors inspect --id <connector> [--json]
  rake config validate --config <file> [--json]
  rake sources list --config <file> [--json]
  rake sources health --config <file> [--source <name>] [--json]
  rake run --config <file> --source <name> --operation <name>
           [--input <json>|--input-file <file>] [--stream] [--max-items <n>]
           [--timeout-ms <n>] [--pretty]
  rake query --config <file> [--dataset <table=source:path[:format]>]...
             [--file-dataset <table=source:descriptor-file>]...
             [--scan-dataset <table=source:descriptor-file>]...
             [--direct-dataset <table=source:absolute-file[:format]>]...
             [--direct-root <absolute-dir>]...
             (--sql <sql> | --sql-file <file>) [--param <value>]...
             [--explain] [--max-rows <n>] [--timeout-ms <n>]
  rake --version
  rake --help

Notes:
  --input - and --input-file - read JSON from stdin (bounded to 1 MiB).
  --plugin <module> loads an explicit connector module exporting "connector"
  (repeatable; relative to cwd; never read from configuration files).
  --dataset declares a file dataset table=source:path[:format], where format is
  csv, json, or jsonl (default csv). Paths are relative to the connector root.
  --file-dataset declares a file dataset from a bounded JSON descriptor
  table=source:descriptor-file. The descriptor accepts path, format, csv, json,
  maxBytes, and directPath; @rake/query validates it before use. A directPath
  dataset also requires at least one --direct-root.
  --scan-dataset declares a caller-described connector scan
  table=source:descriptor-file. The JSON file is bounded to 1 MiB and contains
  the normalized scan descriptor (schema, table, columns, where, maxRows),
  validated by @rake/query and passed unchanged to the connector's scan
  operation. Rake never derives scan descriptors from SQL.
  --direct-dataset declares a local file dataset
  table=source:absolute-file[:format] read in place instead of staged. It
  requires at least one --direct-root; the file must resolve inside an allowed
  directory, be a regular file, and fit the byte limit. The caller asserts the
  local file matches what the source's read would return.
  --direct-root allows in-place reads under an absolute local directory
  (repeatable). File datasets are staged by default unless a direct path and
  --direct-root are supplied.
  --timeout-ms bounds a query invocation (1..86400000 ms). When the deadline
  expires the query is cancelled cooperatively and fails with RAKE_TIMEOUT.
  Query row output is JSON Lines on stdout; plan details go to stderr.
  The isolated execution provider is not exposed by the CLI.`;

interface Execution {
  readonly io: CliIo;
  readonly signal: AbortSignal | undefined;
}

function specFor(command: string, subcommand: string | undefined): OptionSpec {
  const plugin: OptionSpec = { plugin: "list" };
  switch (command) {
    case "connectors":
      return subcommand === "inspect"
        ? { ...plugin, id: "string", json: "boolean" }
        : { ...plugin, json: "boolean" };
    case "config":
      return { ...plugin, config: "string", json: "boolean" };
    case "sources":
      return subcommand === "health"
        ? { ...plugin, config: "string", source: "string", json: "boolean" }
        : { ...plugin, config: "string", json: "boolean" };
    case "run":
      return {
        ...plugin,
        config: "string",
        source: "string",
        operation: "string",
        input: "string",
        "input-file": "string",
        stream: "boolean",
        pretty: "boolean",
        "max-items": "string",
        "timeout-ms": "string",
      };
    case "query":
      return {
        ...plugin,
        config: "string",
        dataset: "list",
        "file-dataset": "list",
        "scan-dataset": "list",
        "direct-dataset": "list",
        "direct-root": "list",
        sql: "string",
        "sql-file": "string",
        param: "list",
        explain: "boolean",
        "max-rows": "string",
        "timeout-ms": "string",
      };
    default:
      throw new UsageError(`Unknown command "${command}"`);
  }
}

async function dispatch(argv: readonly string[], execution: Execution): Promise<number> {
  const command = argv[0];
  if (command === undefined) {
    execution.io.stdout(USAGE);
    return 0;
  }
  if (command === "--help" || command === "-h" || command === "help") {
    execution.io.stdout(USAGE);
    return 0;
  }
  if (command === "--version" || command === "-v") {
    execution.io.stdout(CLI_VERSION);
    return 0;
  }

  const rest = argv.slice(1);
  const grouped = command === "connectors" || command === "config" || command === "sources";
  let subcommand: string | undefined;
  let remaining = rest;
  if (grouped) {
    subcommand = rest[0];
    if (subcommand === undefined) {
      throw new UsageError(`Command "${command}" requires a subcommand`);
    }
    remaining = rest.slice(1);
  }

  const parsed = parseOptions(remaining, specFor(command, subcommand));
  const flags = parsed.flags;
  if (parsed.positionals.length > 0) {
    throw new UsageError(`Unexpected argument "${parsed.positionals[0] ?? ""}"`);
  }

  switch (command) {
    case "connectors":
      if (subcommand === "list") {
        await connectorsList(execution.io, flags);
        return 0;
      }
      if (subcommand === "inspect") {
        await connectorsInspect(execution.io, flags);
        return 0;
      }
      throw new UsageError(`Unknown connectors subcommand "${subcommand ?? ""}"`);
    case "config":
      if (subcommand === "validate") {
        await configValidate(execution.io, flags);
        return 0;
      }
      throw new UsageError(`Unknown config subcommand "${subcommand ?? ""}"`);
    case "sources":
      if (subcommand === "list") {
        await sourcesList(execution.io, flags);
        return 0;
      }
      if (subcommand === "health") {
        await sourcesHealth(execution.io, flags);
        return 0;
      }
      throw new UsageError(`Unknown sources subcommand "${subcommand ?? ""}"`);
    case "run": {
      if (getString(flags, "config") === undefined) {
        throw new UsageError('Option "--config" is required');
      }
      await runOperation(execution.io, flags, execution.signal);
      return 0;
    }
    case "query": {
      if (getString(flags, "config") === undefined) {
        throw new UsageError('Option "--config" is required');
      }
      await runQuery(execution.io, flags, execution.signal);
      return 0;
    }
    default:
      throw new UsageError(`Unknown command "${command}"`);
  }
}

export interface RunCliOptions {
  readonly io?: CliIo;
  /** Cancels the command. When omitted, SIGINT aborts the command. */
  readonly signal?: AbortSignal;
  /** Disable the SIGINT handler (tests). Default: enabled. */
  readonly handleSigint?: boolean;
}

/** Runs one CLI invocation and returns its exit code. */
export async function runCli(
  argv: readonly string[],
  options: RunCliOptions = {},
): Promise<number> {
  const io = options.io ?? createProcessIo();
  const controller = options.signal === undefined ? new AbortController() : undefined;
  const signal = options.signal ?? controller?.signal;
  const handleSigint = options.handleSigint ?? true;
  let interrupted = false;

  const onSigint = (): void => {
    interrupted = true;
    controller?.abort(new RakeError("RAKE_ABORTED", "Interrupted"));
  };
  if (handleSigint) {
    process.on("SIGINT", onSigint);
  }

  try {
    const code = await dispatch(argv, { io, signal });
    return interrupted ? 130 : code;
  } catch (error) {
    const failure = describeFailure(error);
    io.stderr(JSON.stringify(failure.payload));
    return interrupted ? 130 : failure.exitCode;
  } finally {
    if (handleSigint) {
      process.removeListener("SIGINT", onSigint);
    }
  }
}
