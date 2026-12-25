/**
 * Connector API versioning.
 *
 * The SDK and every connector speak a versioned contract. A connector declares
 * the API version it was built against in its manifest. Compatibility is
 * same-major and connector-minor <= host-minor.
 */

export const CONNECTOR_API_VERSION = "1.0.0" as const;

export interface ParsedVersion {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
}

/** Parses a strict `major.minor.patch` version, ignoring build/prerelease suffixes. */
export function parseVersion(value: string): ParsedVersion | undefined {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(value);
  if (match === null) {
    return undefined;
  }
  const [, major, minor, patch] = match;
  return {
    major: Number(major),
    minor: Number(minor),
    patch: Number(patch),
  };
}

/**
 * Returns true when a connector built for `connectorApiVersion` can run on a
 * host exposing `hostApiVersion`.
 */
export function isApiVersionCompatible(
  connectorApiVersion: string,
  hostApiVersion: string = CONNECTOR_API_VERSION,
): boolean {
  const connector = parseVersion(connectorApiVersion);
  const host = parseVersion(hostApiVersion);
  if (connector === undefined || host === undefined) {
    return false;
  }
  return connector.major === host.major && connector.minor <= host.minor;
}
