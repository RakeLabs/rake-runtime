/**
 * Bounded, redacted failure details for query errors.
 *
 * Engine messages can be multi-line, contain absolute filesystem paths, SQL
 * snippets, or credential-like values, and include stack frames. Rake exposes
 * only a short single-line summary as `context.detail` so callers and the CLI
 * get actionable diagnostics without leaking paths, secrets, or engine stacks.
 */

const MAX_DETAIL_LENGTH = 300;
const TRUNCATION_SUFFIX = "...";

const URL = /[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/giu;
const AUTH_SCHEME = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/giu;
const SENSITIVE_ASSIGNMENT =
  /\b(password|passwd|pwd|secret|token|api[_-]?key|apikey|authorization|credential|credentials|private[_-]?key|client[_-]?secret)\b(\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;]+)/giu;
const QUOTED_PATH_LIKE = /(["'])([^"'\r\n]*[\\/][^"'\r\n]*)\1/gu;
const BARE_PATH_LIKE = /[^\s"'<>|,;()]*[\\/][^\s"'<>|,;()]*/gu;
const WHITESPACE = /\s+/gu;

function stripControlCharacters(text: string): string {
  let output = "";
  for (const character of text) {
    const code = character.codePointAt(0) ?? 0;
    const isControl =
      code < 0x20 || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029;
    output += isControl ? " " : character;
  }
  return output;
}

function firstNonEmptyLine(message: string): string {
  for (const line of message.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (trimmed.length > 0) {
      return trimmed;
    }
  }
  return "";
}

/**
 * Summarizes an error for `context.detail`. Returns `undefined` when there is
 * no usable message. The result is single-line, at most 300 characters, has
 * URL credentials and sensitive assignments redacted, and replaces path-like
 * tokens with `<path>`.
 */
export function safeErrorDetail(error: unknown): string | undefined {
  let message: string;
  if (typeof error === "string") {
    message = error;
  } else if (error instanceof Error) {
    message = error.message;
  } else {
    return undefined;
  }

  let detail = firstNonEmptyLine(message);
  if (detail.length === 0) {
    return undefined;
  }

  detail = detail
    .replace(URL, "<url>")
    .replace(AUTH_SCHEME, "$1 <redacted>")
    .replace(SENSITIVE_ASSIGNMENT, "$1$2<redacted>")
    .replace(QUOTED_PATH_LIKE, "$1<path>$1")
    .replace(BARE_PATH_LIKE, "<path>");
  detail = stripControlCharacters(detail).replace(WHITESPACE, " ").trim();

  if (detail.length === 0) {
    return undefined;
  }
  if (detail.length > MAX_DETAIL_LENGTH) {
    detail = `${detail.slice(0, MAX_DETAIL_LENGTH - TRUNCATION_SUFFIX.length).trimEnd()}${TRUNCATION_SUFFIX}`;
  }
  return detail;
}
