/**
 * Capability identifiers.
 *
 * Capabilities describe what a source can actually do. A connector must never
 * advertise a capability it does not implement. The known set below documents
 * the capabilities the framework currently understands; connectors may declare
 * custom capability ids, but they must document them.
 */

export const KNOWN_CAPABILITIES = [
  "storage.list",
  "storage.read",
  "storage.write",
  "storage.stat",
  "storage.delete",
  "database.query",
  "database.execute",
  "database.schema",
  "database.transaction",
  "api.request",
  "api.paginate",
  "messaging.publish",
  "messaging.subscribe",
  "messaging.ack",
  "dataset.scan",
] as const;

export type KnownCapability = (typeof KNOWN_CAPABILITIES)[number];

/**
 * A capability id. The `string & {}` member keeps editor autocompletion for the
 * known set while still permitting documented custom capabilities.
 */
export type CapabilityId = KnownCapability | (string & {});

/** Returns true when `value` is one of the framework's known capabilities. */
export function isKnownCapability(value: string): value is KnownCapability {
  return (KNOWN_CAPABILITIES as readonly string[]).includes(value);
}

/** Returns true when `declared` contains `required`. */
export function hasCapability(declared: readonly CapabilityId[], required: CapabilityId): boolean {
  return declared.includes(required);
}

/** Returns the subset of `required` that is missing from `declared`. */
export function missingCapabilities(
  declared: readonly CapabilityId[],
  required: readonly CapabilityId[],
): CapabilityId[] {
  return required.filter((capability) => !declared.includes(capability));
}
