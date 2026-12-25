/**
 * Logging contract.
 *
 * Core and connectors depend only on this interface, never on a concrete
 * logger. Field values are expected to be redacted before they reach a sink;
 * Rake's built-in loggers do this for you.
 */

export type LogFields = Readonly<Record<string, unknown>>;

export type LogLevel = "debug" | "info" | "warn" | "error";

export interface Logger {
  debug(message: string, fields?: LogFields): void;
  info(message: string, fields?: LogFields): void;
  warn(message: string, fields?: LogFields): void;
  error(message: string, fields?: LogFields): void;
}

/** A logger that discards everything. Useful in tests and as a safe default. */
export const silentLogger: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};
