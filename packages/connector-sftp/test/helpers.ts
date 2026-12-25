import { type ConnectorContext, type OperationContext, RakeError } from "@rake/connector-sdk";
import { type SftpConfig, sftpConfigValidator } from "../src/config.js";

/** A syntactically valid OpenSSH host key line for tests. */
export const TEST_HOST_KEY = `ssh-ed25519 ${Buffer.from("fake-host-key-material").toString(
  "base64",
)} test@example`;

/** A second, unrelated host key. */
export const OTHER_HOST_KEY = `ssh-ed25519 ${Buffer.from("other-host-key-material").toString(
  "base64",
)} other@example`;

export function makeConfig(overrides: Record<string, unknown> = {}): SftpConfig {
  return sftpConfigValidator.parse({
    host: "sftp.example.test",
    username: "deploy",
    root: "/export",
    password: "hunter2",
    hostKeys: [TEST_HOST_KEY],
    ...overrides,
  });
}

export interface ContextOptions {
  readonly secrets?: Readonly<Record<string, string>>;
  readonly signal?: AbortSignal;
  readonly operation?: string;
}

export function makeContext(options: ContextOptions = {}): OperationContext {
  const secrets = options.secrets ?? {};
  return {
    sourceName: "test",
    signal: options.signal ?? new AbortController().signal,
    logger: {
      debug: () => {},
      info: () => {},
      warn: () => {},
      error: () => {},
    },
    secrets: {
      get(reference: string): string {
        const value = secrets[reference];
        if (value === undefined) {
          throw new RakeError("RAKE_CONFIG_INVALID", `Missing test secret ${reference}`);
        }
        return value;
      },
    },
    limits: {},
    correlationId: "test",
    timeoutMs: undefined,
    operation: options.operation ?? "test",
    deadline: undefined,
  };
}

/** Narrows an unknown rejection to an OperationContext-free connector context. */
export function asConnectorContext(context: OperationContext): ConnectorContext {
  return context;
}
