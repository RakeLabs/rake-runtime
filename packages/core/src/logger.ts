import { type LogFields, type Logger, type LogLevel, redactFields } from "@rake/connector-sdk";

const LEVEL_ORDER: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

export interface ConsoleLoggerOptions {
  /** Minimum level to emit. Defaults to `info`. */
  readonly level?: LogLevel;
  /** Sink for formatted lines. Defaults to stdout/stderr. */
  readonly sink?: (line: string, level: LogLevel) => void;
}

function defaultSink(line: string, level: LogLevel): void {
  const stream = level === "error" || level === "warn" ? process.stderr : process.stdout;
  stream.write(`${line}\n`);
}

function format(message: string, fields: LogFields | undefined): string {
  const redacted = redactFields(fields);
  const keys = Object.keys(redacted);
  if (keys.length === 0) {
    return message;
  }
  return `${message} ${JSON.stringify(redacted)}`;
}

/** Creates a redaction-aware console logger. */
export function createConsoleLogger(options: ConsoleLoggerOptions = {}): Logger {
  const threshold = LEVEL_ORDER[options.level ?? "info"];
  const sink = options.sink ?? defaultSink;

  const emit = (level: LogLevel, message: string, fields?: LogFields): void => {
    if (LEVEL_ORDER[level] < threshold) {
      return;
    }
    sink(`[rake:${level}] ${format(message, fields)}`, level);
  };

  return {
    debug: (message, fields) => emit("debug", message, fields),
    info: (message, fields) => emit("info", message, fields),
    warn: (message, fields) => emit("warn", message, fields),
    error: (message, fields) => emit("error", message, fields),
  };
}
