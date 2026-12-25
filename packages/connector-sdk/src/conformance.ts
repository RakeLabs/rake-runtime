/**
 * Connector conformance checks.
 *
 * The kit is runner-agnostic: it returns a report, and the connector's test
 * suite asserts `report.passed`. This keeps the SDK free of any test-runner
 * dependency while still enforcing the lifecycle contract.
 */

import { missingCapabilities } from "./capabilities.js";
import type { ConnectorFactory, ConnectorInstance } from "./connector.js";
import type { ConnectorContext } from "./context.js";
import { isRakeError, RakeError } from "./errors.js";
import { silentLogger } from "./logger.js";
import { assertValidManifest, type ConnectorManifest } from "./manifest.js";

export interface ConformanceCheck {
  readonly name: string;
  readonly passed: boolean;
  readonly error?: string;
}

export interface ConformanceReport {
  readonly connectorId: string;
  readonly passed: boolean;
  readonly checks: readonly ConformanceCheck[];
}

export interface ConformanceOptions<TConfig> {
  /** Builds a configuration the connector must accept. */
  readonly createConfig: () => TConfig;
  /** Configurations the connector must reject. */
  readonly invalidConfigs?: readonly unknown[];
  /** Optional connector-specific behaviour check. */
  readonly exercise?: (instance: ConnectorInstance, context: ConnectorContext) => Promise<void>;
}

function describeError(error: unknown): string {
  if (isRakeError(error)) {
    return `${error.code}: ${error.message}`;
  }
  return error instanceof Error ? error.message : String(error);
}

function createConformanceContext(signal: AbortSignal): ConnectorContext {
  return {
    sourceName: "conformance",
    signal,
    logger: silentLogger,
    secrets: {
      get: (reference: string): never => {
        throw new RakeError(
          "RAKE_CONFIG_INVALID",
          `Conformance context has no secret provider (requested ${reference})`,
        );
      },
    },
    limits: {},
    correlationId: "conformance",
    timeoutMs: undefined,
  };
}

function checkManifest(manifest: ConnectorManifest): void {
  assertValidManifest(manifest);
  for (const operation of manifest.operations) {
    const missing = missingCapabilities(manifest.capabilities, operation.requiredCapabilities);
    if (missing.length > 0) {
      throw new RakeError(
        "RAKE_MANIFEST_INVALID",
        `Operation ${operation.name} requires undeclared capabilities: ${missing.join(", ")}`,
      );
    }
  }
}

/**
 * Runs the standard conformance suite against a connector factory.
 * Never throws for a failed check; inspect `report.passed`.
 */
export async function runConnectorConformance<TConfig>(
  factory: ConnectorFactory,
  options: ConformanceOptions<TConfig>,
): Promise<ConformanceReport> {
  const checks: ConformanceCheck[] = [];
  const controller = new AbortController();
  const context = createConformanceContext(controller.signal);

  const record = async (name: string, run: () => void | Promise<void>): Promise<void> => {
    try {
      await run();
      checks.push({ name, passed: true });
    } catch (error) {
      checks.push({ name, passed: false, error: describeError(error) });
    }
  };

  await record("manifest is valid", () => {
    checkManifest(factory.manifest);
  });

  await record("valid configuration is accepted", () => {
    factory.validateConfig(options.createConfig());
  });

  for (const [index, invalidConfig] of (options.invalidConfigs ?? []).entries()) {
    await record(`invalid configuration #${index + 1} is rejected`, () => {
      let accepted = false;
      try {
        factory.validateConfig(invalidConfig);
        accepted = true;
      } catch {
        accepted = false;
      }
      if (accepted) {
        throw new Error("Configuration was accepted but should have been rejected");
      }
    });
  }

  let instance: ConnectorInstance | undefined;
  try {
    instance = await factory.create(options.createConfig(), context);
    checks.push({ name: "instance can be created", passed: true });
  } catch (error) {
    checks.push({
      name: "instance can be created",
      passed: false,
      error: describeError(error),
    });
  }

  if (instance !== undefined) {
    const created = instance;
    await record("connect, health check, and close succeed", async () => {
      await created.connect(context);
      const health = await created.healthCheck(context);
      if (!["healthy", "degraded", "unhealthy"].includes(health.status)) {
        throw new Error(`Unexpected health status: ${String(health.status)}`);
      }
      await created.close();
    });

    await record("close is idempotent", async () => {
      await created.close();
    });

    if (options.exercise !== undefined) {
      const exercise = options.exercise;
      await record("connector-specific exercise", async () => {
        const fresh = await factory.create(options.createConfig(), context);
        try {
          await fresh.connect(context);
          await exercise(fresh, context);
        } finally {
          await fresh.close();
        }
      });
    }
  }

  return {
    connectorId: factory.manifest.id,
    passed: checks.every((check) => check.passed),
    checks,
  };
}
