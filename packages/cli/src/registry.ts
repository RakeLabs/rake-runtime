/**
 * Built-in, allow-listed connectors.
 *
 * The CLI never loads a connector because a config file names a package. Only
 * these ids are available, and only by explicit construction. Adding a
 * connector to the CLI is a code change reviewed like any other dependency.
 */

import { filesystemConnector } from "@rake/connector-filesystem";
import { postgresConnector } from "@rake/connector-postgres";
import { restConnector } from "@rake/connector-rest";
import { createSftpConnector } from "@rake/connector-sftp";
import { type ConnectorFactory, RakeError } from "@rake/connector-sdk";

/** Allow-listed connector factories keyed by manifest id. */
export const BUILT_IN_CONNECTORS: Readonly<Record<string, ConnectorFactory>> = Object.freeze({
  filesystem: filesystemConnector,
  postgres: postgresConnector,
  rest: restConnector,
  sftp: createSftpConnector(),
});

export type ConnectorRegistry = Readonly<Record<string, ConnectorFactory>>;

/**
 * Adds explicitly loaded plugin factories to a base registry.
 *
 * A plugin may not silently replace a built-in connector; id collisions fail
 * before any runtime is created.
 */
export function mergeConnectorRegistries(
  base: ConnectorRegistry,
  additions: readonly ConnectorFactory[],
): ConnectorRegistry {
  const merged: Record<string, ConnectorFactory> = { ...base };
  for (const factory of additions) {
    const id = factory.manifest.id;
    if (merged[id] !== undefined) {
      throw new RakeError(
        "RAKE_CONFIG_INVALID",
        `Plugin connector id "${id}" conflicts with an existing connector`,
        { context: { connector: id } },
      );
    }
    merged[id] = factory;
  }
  return Object.freeze(merged);
}
