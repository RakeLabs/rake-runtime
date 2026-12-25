import { createHash, createHmac } from "node:crypto";
import { RakeError } from "@rake/connector-sdk";

/**
 * Host-key verification support.
 *
 * Rake never disables host-key verification. A connector is valid only when it
 * is configured with at least one trusted host key, SHA256 fingerprint, or
 * `known_hosts` file/line, and every SSH handshake is checked against that set.
 *
 * OpenSSH certificate host keys are not used. The `ssh2` client cannot negotiate
 * the `*-cert-v01@openssh.com` host-key algorithms (they are absent from its
 * supported list and its key-exchange code accepts only plain key types), so a
 * certificate could never reach this verifier. `@cert-authority` lines are
 * parsed but never trusted; pin the host's plain key or its fingerprint instead.
 */

const SUPPORTED_KEY_TYPES = [
  "ssh-ed25519",
  "ssh-rsa",
  "ecdsa-sha2-nistp256",
  "ecdsa-sha2-nistp384",
  "ecdsa-sha2-nistp521",
  "ssh-dss",
] as const;

const KNOWN_HOSTS_MARKERS = ["@cert-authority", "@revoked"] as const;
type KnownHostsMarker = (typeof KNOWN_HOSTS_MARKERS)[number];

export interface HostKeyConfig {
  /** Host name used to match `knownHosts` entries. */
  readonly host?: string | undefined;
  /** SSH port used to match `knownHosts` entries. Defaults to 22. */
  readonly port?: number | undefined;
  /** OpenSSH public key lines, e.g. `ssh-ed25519 AAAA... comment`. */
  readonly hostKeys?: readonly string[] | undefined;
  /** SHA256 fingerprints in OpenSSH form, e.g. `SHA256:abc...`. */
  readonly hostKeyFingerprints?: readonly string[] | undefined;
  /** OpenSSH `known_hosts` lines, including host patterns and markers. */
  readonly knownHosts?: readonly string[] | undefined;
  /** Local `known_hosts` file read at connect time. */
  readonly knownHostsFile?: string | undefined;
}

/** One parsed `known_hosts` line. */
export interface ParsedKnownHostsEntry {
  readonly marker: KnownHostsMarker | undefined;
  readonly patterns: readonly string[];
  readonly key: Buffer;
}

function isSupportedKeyType(value: string): boolean {
  return (SUPPORTED_KEY_TYPES as readonly string[]).includes(value);
}

function decodeBase64Exact(encoded: string): Buffer | undefined {
  if (encoded.length === 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) {
    return undefined;
  }
  const decoded = Buffer.from(encoded, "base64");
  if (decoded.length === 0) {
    return undefined;
  }
  const normalizedInput = encoded.replace(/=+$/, "");
  const normalizedOutput = decoded.toString("base64").replace(/=+$/, "");
  return normalizedInput === normalizedOutput ? decoded : undefined;
}

/**
 * Parses an OpenSSH public key line into the raw key blob that ssh2 reports to
 * its `hostVerifier` callback.
 */
export function parseOpenSshHostKey(line: string): Buffer | undefined {
  const tokens = line.trim().split(/\s+/);
  const [type, encoded] = tokens;
  if (type === undefined || encoded === undefined || !isSupportedKeyType(type)) {
    return undefined;
  }
  return decodeBase64Exact(encoded);
}

/** Normalizes an OpenSSH `SHA256:` fingerprint, or returns undefined if invalid. */
export function normalizeSha256Fingerprint(value: string): string | undefined {
  if (!value.startsWith("SHA256:")) {
    return undefined;
  }
  const decoded = decodeBase64Exact(value.slice("SHA256:".length));
  if (decoded === undefined) {
    return undefined;
  }
  return `SHA256:${decoded.toString("base64").replace(/=+$/, "")}`;
}

/** Computes the OpenSSH SHA256 fingerprint of a raw host key blob. */
export function sha256Fingerprint(key: Buffer): string {
  return `SHA256:${createHash("sha256").update(key).digest("base64").replace(/=+$/, "")}`;
}

/**
 * Parses one OpenSSH `known_hosts` line.
 *
 * Returns `undefined` for comments, blank lines, unsupported markers, and
 * malformed entries. Certificate authorities are parsed but ignored by the
 * verifier because OpenSSH host certificates are not supported.
 */
export function parseKnownHostsEntry(line: string): ParsedKnownHostsEntry | undefined {
  const trimmed = line.trim();
  if (trimmed.length === 0 || trimmed.startsWith("#")) {
    return undefined;
  }
  const tokens = trimmed.split(/\s+/);
  let marker: KnownHostsMarker | undefined;
  const first = tokens[0];
  if (first?.startsWith("@")) {
    if (first !== "@cert-authority" && first !== "@revoked") {
      return undefined;
    }
    marker = first;
    tokens.shift();
  }

  const [patternsToken, keyType, encoded] = tokens;
  if (patternsToken === undefined || keyType === undefined || encoded === undefined) {
    return undefined;
  }
  const key = parseOpenSshHostKey(`${keyType} ${encoded}`);
  if (key === undefined) {
    return undefined;
  }
  const patterns = patternsToken.split(",").filter((pattern) => pattern.length > 0);
  if (patterns.length === 0) {
    return undefined;
  }
  return { marker, patterns, key };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.+^${}()|[\]\\]/g, "\\$&");
}

function wildcardMatches(pattern: string, value: string): boolean {
  const source = escapeRegExp(pattern).replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${source}$`, "i").test(value);
}

function hashedHostMatches(pattern: string, value: string): boolean | undefined {
  if (!pattern.startsWith("|1|")) {
    return undefined;
  }
  const parts = pattern.slice("|1|".length).split("|");
  const [saltText, hashText] = parts;
  if (parts.length !== 2 || saltText === undefined || hashText === undefined) {
    return false;
  }
  const salt = decodeBase64Exact(saltText);
  const expected = decodeBase64Exact(hashText);
  if (salt === undefined || expected === undefined) {
    return false;
  }
  const actual = createHmac("sha1", salt).update(value).digest();
  return actual.equals(expected);
}

function matchesHostPattern(pattern: string, value: string): boolean {
  const hashed = hashedHostMatches(pattern, value);
  return hashed ?? wildcardMatches(pattern, value);
}

/**
 * Returns whether a parsed `known_hosts` entry applies to the configured host.
 *
 * Plain patterns and `*`/`?` wildcards are supported, negation with `!` is
 * honoured, hashed host names (`|1|salt|hash`) are supported, and non-default
 * ports use OpenSSH's `[host]:port` form.
 */
export function knownHostsEntryMatches(
  entry: ParsedKnownHostsEntry,
  host: string,
  port = 22,
): boolean {
  if (host.length === 0) {
    return false;
  }
  const names = port === 22 ? [host, `[${host}]:22`] : [`[${host}]:${port}`];
  let positive = false;
  for (const pattern of entry.patterns) {
    const negated = pattern.startsWith("!");
    const value = negated ? pattern.slice(1) : pattern;
    const matched = names.some((name) => matchesHostPattern(value, name));
    if (negated && matched) {
      return false;
    }
    if (!negated && matched) {
      positive = true;
    }
  }
  return positive;
}

/** Returns every configuration problem with the supplied host-key material. */
export function collectHostKeyIssues(config: HostKeyConfig): string[] {
  const issues: string[] = [];
  const keys = config.hostKeys ?? [];
  const fingerprints = config.hostKeyFingerprints ?? [];
  const knownHosts = config.knownHosts ?? [];
  const parsedKnownHosts = knownHosts.filter((line) => parseKnownHostsEntry(line) !== undefined);

  if (
    keys.length === 0 &&
    fingerprints.length === 0 &&
    parsedKnownHosts.length === 0 &&
    config.knownHostsFile === undefined
  ) {
    issues.push(
      "host verification cannot be disabled: configure hostKeys, hostKeyFingerprints, or knownHosts/knownHostsFile",
    );
  }
  keys.forEach((line, index) => {
    if (parseOpenSshHostKey(line) === undefined) {
      issues.push(`hostKeys[${index}] is not a valid OpenSSH public key line`);
    }
  });
  fingerprints.forEach((value, index) => {
    if (normalizeSha256Fingerprint(value) === undefined) {
      issues.push(`hostKeyFingerprints[${index}] must be a SHA256:... fingerprint`);
    }
  });
  knownHosts.forEach((line, index) => {
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) {
      return;
    }
    if (parseKnownHostsEntry(line) === undefined) {
      issues.push(`knownHosts[${index}] is not a valid known_hosts entry`);
    }
  });
  return issues;
}

/** Throws a configuration error when host-key material is missing or malformed. */
export function assertValidHostKeyConfig(config: HostKeyConfig): void {
  const issues = collectHostKeyIssues(config);
  if (issues.length > 0) {
    throw new RakeError("RAKE_CONFIG_INVALID", "Invalid SFTP host-key configuration", {
      context: { issues },
    });
  }
}

/**
 * Builds the verifier passed to the SSH client. It accepts a key when it
 * exactly matches a configured OpenSSH key, its SHA256 fingerprint matches, or
 * it matches a trusted `known_hosts` entry for the configured host and port.
 * A matching `@revoked` entry always rejects the key, and a matching
 * `@cert-authority` entry never trusts the authority key itself.
 */
export function createHostKeyVerifier(config: HostKeyConfig): (key: Buffer) => boolean {
  const trustedKeys = (config.hostKeys ?? [])
    .map((line) => parseOpenSshHostKey(line))
    .filter((key): key is Buffer => key !== undefined);
  const trustedFingerprints = new Set(
    (config.hostKeyFingerprints ?? [])
      .map((value) => normalizeSha256Fingerprint(value))
      .filter((value): value is string => value !== undefined),
  );

  const host = config.host ?? "";
  const port = config.port ?? 22;
  const matching = (config.knownHosts ?? [])
    .map((line) => parseKnownHostsEntry(line))
    .filter((entry): entry is ParsedKnownHostsEntry => entry !== undefined)
    .filter((entry) => knownHostsEntryMatches(entry, host, port));
  const trustedKnownHosts = matching
    .filter((entry) => entry.marker === undefined)
    .map((entry) => entry.key);
  const revokedKnownHosts = matching
    .filter((entry) => entry.marker === "@revoked")
    .map((entry) => entry.key);

  return (key: Buffer): boolean => {
    if (revokedKnownHosts.some((revoked) => revoked.equals(key))) {
      return false;
    }
    return (
      trustedKeys.some((trusted) => trusted.equals(key)) ||
      trustedKnownHosts.some((trusted) => trusted.equals(key)) ||
      trustedFingerprints.has(sha256Fingerprint(key))
    );
  };
}
