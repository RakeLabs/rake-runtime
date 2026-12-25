/**
 * Small, dependency-free command-line parser.
 *
 * Flags are long-form (`--name`, `--name=value`). Commands are dispatched by the
 * caller; the parser only handles options and positionals. Unknown options and
 * missing values are usage errors, never silently ignored.
 */

/** A command-line usage problem. Reported with exit code 2. */
export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UsageError";
  }
}

export type OptionKind = "boolean" | "string" | "list";
export type OptionSpec = Readonly<Record<string, OptionKind>>;
export type OptionValue = string | true | readonly string[];
export type ParsedFlags = ReadonlyMap<string, OptionValue>;

export interface ParsedOptions {
  readonly flags: ParsedFlags;
  readonly positionals: readonly string[];
}

function setOption(
  flags: Map<string, OptionValue>,
  name: string,
  kind: OptionKind,
  value: string | undefined,
): void {
  if (kind === "boolean") {
    if (value !== undefined) {
      throw new UsageError(`Option "--${name}" does not take a value`);
    }
    flags.set(name, true);
    return;
  }
  if (value === undefined || value.length === 0) {
    throw new UsageError(`Option "--${name}" requires a non-empty value`);
  }
  if (kind === "list") {
    const existing = flags.get(name);
    if (existing === undefined) {
      flags.set(name, [value]);
    } else if (Array.isArray(existing)) {
      flags.set(name, [...existing, value]);
    } else {
      throw new UsageError(`Option "--${name}" cannot be repeated`);
    }
    return;
  }
  if (flags.has(name)) {
    throw new UsageError(`Option "--${name}" cannot be repeated`);
  }
  flags.set(name, value);
}

/** Parses options using an explicit allow-list of flag names and kinds. */
export function parseOptions(argv: readonly string[], spec: OptionSpec): ParsedOptions {
  const flags = new Map<string, OptionValue>();
  const positionals: string[] = [];
  let index = 0;
  let endOfFlags = false;

  while (index < argv.length) {
    const argument = argv[index];
    index += 1;
    if (argument === undefined) {
      break;
    }
    if (argument === "--") {
      endOfFlags = true;
      continue;
    }
    if (!endOfFlags && argument.startsWith("--")) {
      const separator = argument.indexOf("=");
      const name = separator === -1 ? argument.slice(2) : argument.slice(2, separator);
      const inline = separator === -1 ? undefined : argument.slice(separator + 1);
      if (name.length === 0) {
        throw new UsageError("Empty option name");
      }
      const kind = spec[name];
      if (kind === undefined) {
        throw new UsageError(`Unknown option "--${name}"`);
      }
      if (kind === "boolean") {
        setOption(flags, name, kind, inline);
        continue;
      }
      if (inline !== undefined) {
        setOption(flags, name, kind, inline);
        continue;
      }
      const next = argv[index];
      if (next === undefined || next.startsWith("--")) {
        throw new UsageError(`Option "--${name}" requires a value`);
      }
      index += 1;
      setOption(flags, name, kind, next);
      continue;
    }
    positionals.push(argument);
  }

  return { flags, positionals };
}

export function getString(flags: ParsedFlags, name: string): string | undefined {
  const value = flags.get(name);
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "string") {
    throw new UsageError(`Option "--${name}" requires a value`);
  }
  return value;
}

export function requireString(flags: ParsedFlags, name: string): string {
  const value = getString(flags, name);
  if (value === undefined) {
    throw new UsageError(`Option "--${name}" is required`);
  }
  return value;
}

export function getBoolean(flags: ParsedFlags, name: string): boolean {
  return flags.get(name) === true;
}

export function getList(flags: ParsedFlags, name: string): readonly string[] {
  const value = flags.get(name);
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value)) {
    throw new UsageError(`Option "--${name}" requires a value`);
  }
  return value;
}

/** Parses a positive integer option with an explicit upper bound. */
export function parsePositiveInteger(
  raw: string | undefined,
  name: string,
  min: number,
  max: number,
): number | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (!/^[0-9]+$/.test(raw)) {
    throw new UsageError(`Option "--${name}" must be a positive integer`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new UsageError(
      `Option "--${name}" must be an integer between ${String(min)} and ${String(max)}`,
    );
  }
  return value;
}
