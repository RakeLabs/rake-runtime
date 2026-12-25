import { type ConfigValidator, type JsonSchema, RakeError } from "@rake/connector-sdk";
import { z } from "zod";
import { assertValidHostKeyConfig } from "./hostkey.js";
import { isAbsoluteRemotePath } from "./paths.js";

const MEBIBYTE = 1024 * 1024;

const secretReference = z
  .string()
  .min(1)
  .describe("Reference resolved through the runtime secret provider; never the secret itself.");

/** SFTP connector configuration. */
export const sftpConfigSchema = z
  .object({
    host: z.string().min(1).describe("SFTP host name or IP address."),
    port: z.number().int().min(1).max(65_535).default(22).describe("SSH port."),
    username: z.string().min(1).describe("SSH username."),
    root: z
      .string()
      .min(1)
      .refine(
        (value) => isAbsoluteRemotePath(value),
        "root must be an absolute POSIX path on the remote server",
      )
      .describe("Absolute remote directory the connector is confined to."),
    password: z
      .string()
      .min(1)
      .optional()
      .describe(
        "Inline password. Discouraged; prefer passwordSecret so it stays out of config files.",
      ),
    passwordSecret: secretReference.optional(),
    privateKey: z
      .string()
      .min(1)
      .optional()
      .describe("Inline OpenSSH private key. Discouraged; prefer privateKeySecret."),
    privateKeySecret: secretReference.optional(),
    passphrase: z
      .string()
      .optional()
      .describe("Inline private-key passphrase. Discouraged; prefer passphraseSecret."),
    passphraseSecret: secretReference.optional(),
    hostKeys: z
      .array(z.string().min(1))
      .optional()
      .describe("Trusted OpenSSH public key lines, e.g. ssh-ed25519 AAAA..."),
    hostKeyFingerprints: z
      .array(z.string().min(1))
      .optional()
      .describe("Trusted SHA256 host-key fingerprints, e.g. SHA256:abc..."),
    knownHostsFile: z
      .string()
      .min(1)
      .optional()
      .describe(
        "Local OpenSSH known_hosts file read at connect time. Supports plain, wildcard, negated, hashed, @revoked, and [host]:port entries.",
      ),
    knownHosts: z
      .array(z.string().min(1))
      .optional()
      .describe("Inline OpenSSH known_hosts lines, combined with any knownHostsFile."),
    readyTimeoutMs: z
      .number()
      .int()
      .positive()
      .max(300_000)
      .default(20_000)
      .describe("Maximum time to wait for the SSH handshake."),
    followSymlinks: z
      .boolean()
      .default(false)
      .describe("Follow symlinks, but only when the real target stays inside the root."),
    includeHidden: z
      .boolean()
      .default(false)
      .describe("Include dot-prefixed entries in list results by default."),
    maxReadBytes: z
      .number()
      .int()
      .positive()
      .max(1024 * MEBIBYTE)
      .default(64 * MEBIBYTE)
      .describe("Maximum bytes a single read may return."),
    maxWriteBytes: z
      .number()
      .int()
      .positive()
      .max(1024 * MEBIBYTE)
      .default(64 * MEBIBYTE)
      .describe("Maximum bytes a single write may accept."),
    maxListEntries: z
      .number()
      .int()
      .positive()
      .max(1_000_000)
      .default(10_000)
      .describe("Maximum entries a single list call may return."),
    maxDeleteEntries: z
      .number()
      .int()
      .positive()
      .max(1_000_000)
      .default(10_000)
      .describe("Maximum entries a recursive delete may remove."),
  })
  .strict()
  .superRefine((value, context) => {
    const passwordMethods =
      Number(value.password !== undefined) + Number(value.passwordSecret !== undefined);
    const keyMethods =
      Number(value.privateKey !== undefined) + Number(value.privateKeySecret !== undefined);

    if (passwordMethods > 1) {
      context.addIssue({
        code: "custom",
        message: "configure at most one of password or passwordSecret",
        path: ["password"],
      });
    }
    if (keyMethods > 1) {
      context.addIssue({
        code: "custom",
        message: "configure at most one of privateKey or privateKeySecret",
        path: ["privateKey"],
      });
    }
    if (passwordMethods === 0 && keyMethods === 0) {
      context.addIssue({
        code: "custom",
        message:
          "configure one authentication method: password/passwordSecret or privateKey/privateKeySecret",
        path: ["passwordSecret"],
      });
    }
    if (passwordMethods > 0 && keyMethods > 0) {
      context.addIssue({
        code: "custom",
        message: "configure either password or private-key authentication, not both",
        path: ["privateKeySecret"],
      });
    }
    const hasPassphrase = value.passphrase !== undefined || value.passphraseSecret !== undefined;
    if (hasPassphrase && keyMethods === 0) {
      context.addIssue({
        code: "custom",
        message: "a passphrase is only valid together with private-key authentication",
        path: ["passphraseSecret"],
      });
    }
  });

export type SftpConfig = z.infer<typeof sftpConfigSchema>;

function describeIssues(error: z.ZodError): ReadonlyArray<Record<string, unknown>> {
  return error.issues.map((issue) => ({
    path: issue.path.join("."),
    message: issue.message,
  }));
}

export const sftpConfigValidator: ConfigValidator<SftpConfig> = {
  parse(input: unknown): SftpConfig {
    const result = sftpConfigSchema.safeParse(input);
    if (!result.success) {
      throw new RakeError("RAKE_CONFIG_INVALID", "Invalid SFTP connector configuration", {
        context: { issues: describeIssues(result.error) },
      });
    }
    // Host-key material is validated separately so the error can list every
    // problem at once and never falls back to "trust any host".
    assertValidHostKeyConfig(result.data);
    return result.data;
  },
  toJsonSchema(): JsonSchema {
    return z.toJSONSchema(sftpConfigSchema) as JsonSchema;
  },
};
