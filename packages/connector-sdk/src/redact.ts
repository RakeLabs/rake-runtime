/**
 * Secret and credential redaction utilities.
 *
 * These helpers are deliberately conservative: anything whose key looks
 * sensitive is replaced wholesale, and URL-embedded credentials are stripped
 * from strings. They are used by the error type and by loggers, so that
 * credentials never reach logs or error payloads.
 */

export const REDACTED = "[REDACTED]";

const SENSITIVE_KEY_PATTERN =
  /(pass(word|phrase)?|secret|token|api[-_]?key|private[-_]?key|credential|authorization|cookie|session|connection[-_]?string)/i;

const URL_CREDENTIALS = /([a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+):([^/\s@]+)@/gi;

/** Returns true when a field name should be treated as sensitive. */
export function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEY_PATTERN.test(key);
}

/** Removes `user:password@` credentials from any URL-like text. */
export function redactUrlCredentials(value: string): string {
  return value.replace(URL_CREDENTIALS, `$1${REDACTED}@`);
}

/**
 * Deeply redacts sensitive keys and URL credentials from an arbitrary value.
 * Cycles are replaced with `"[Circular]"`. Errors are flattened to name,
 * message and optional code.
 */
export function redact(value: unknown, seen: WeakSet<object> = new WeakSet<object>()): unknown {
  if (typeof value === "string") {
    return redactUrlCredentials(value);
  }
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (value instanceof Error) {
    const code = (value as { code?: unknown }).code;
    return {
      name: value.name,
      message: redactUrlCredentials(value.message),
      ...(code === undefined ? {} : { code }),
    };
  }
  if (seen.has(value)) {
    return "[Circular]";
  }
  seen.add(value);
  if (Array.isArray(value)) {
    return value.map((item) => redact(item, seen));
  }
  const result: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    result[key] = isSensitiveKey(key) ? REDACTED : redact(item, seen);
  }
  return result;
}

/** Redacts a plain record of log fields. */
export function redactFields(
  fields: Readonly<Record<string, unknown>> | undefined,
): Record<string, unknown> {
  if (fields === undefined) {
    return {};
  }
  return redact(fields) as Record<string, unknown>;
}
