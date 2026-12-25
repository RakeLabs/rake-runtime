import { RakeError } from "@rake/connector-sdk";
import { describe, expect, it } from "vitest";
import { sftpConfigSchema, sftpConfigValidator } from "../src/config.js";
import { makeConfig, OTHER_HOST_KEY, TEST_HOST_KEY } from "./helpers.js";

function expectInvalid(input: unknown): RakeError {
  try {
    sftpConfigValidator.parse(input);
  } catch (error) {
    expect(error).toBeInstanceOf(RakeError);
    const rakeError = error as RakeError;
    expect(rakeError.code).toBe("RAKE_CONFIG_INVALID");
    expect(Array.isArray(rakeError.context.issues)).toBe(true);
    return rakeError;
  }
  throw new Error("Expected configuration to be rejected");
}

describe("sftp config", () => {
  it("applies safe defaults", () => {
    const config = makeConfig();
    expect(config.port).toBe(22);
    expect(config.readyTimeoutMs).toBe(20_000);
    expect(config.followSymlinks).toBe(false);
    expect(config.includeHidden).toBe(false);
    expect(config.maxReadBytes).toBe(64 * 1024 * 1024);
    expect(config.maxListEntries).toBe(10_000);
  });

  it("accepts secret references instead of inline credentials", () => {
    const config = sftpConfigValidator.parse({
      host: "sftp.example.test",
      username: "deploy",
      root: "/export",
      passwordSecret: "sftp/password",
      hostKeyFingerprints: ["SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"],
    });
    expect(config.passwordSecret).toBe("sftp/password");
    expect(config.password).toBeUndefined();
  });

  it("accepts private-key authentication with a passphrase reference", () => {
    const config = sftpConfigValidator.parse({
      host: "sftp.example.test",
      username: "deploy",
      root: "/export",
      privateKeySecret: "sftp/key",
      passphraseSecret: "sftp/passphrase",
      hostKeys: [TEST_HOST_KEY],
    });
    expect(config.privateKeySecret).toBe("sftp/key");
  });

  it("requires host-key material", () => {
    const error = expectInvalid({
      host: "sftp.example.test",
      username: "deploy",
      root: "/export",
      password: "hunter2",
    });
    expect(JSON.stringify(error.context)).toContain("cannot be disabled");
  });

  it("accepts known_hosts inline lines or a file instead of explicit keys", () => {
    const inline = sftpConfigValidator.parse({
      host: "sftp.example.test",
      username: "deploy",
      root: "/export",
      password: "hunter2",
      knownHosts: [`sftp.example.test ${TEST_HOST_KEY}`],
    });
    expect(inline.knownHosts).toHaveLength(1);

    const file = sftpConfigValidator.parse({
      host: "sftp.example.test",
      username: "deploy",
      root: "/export",
      password: "hunter2",
      knownHostsFile: "C:/Users/deploy/.ssh/known_hosts",
    });
    expect(file.knownHostsFile).toContain("known_hosts");
  });

  it("rejects malformed inline known_hosts lines", () => {
    expectInvalid({
      host: "sftp.example.test",
      username: "deploy",
      root: "/export",
      password: "hunter2",
      knownHosts: ["not a known_hosts line"],
    });
  });

  it("rejects malformed host keys", () => {
    expectInvalid({
      host: "sftp.example.test",
      username: "deploy",
      root: "/export",
      password: "hunter2",
      hostKeys: ["not-a-key"],
    });
  });

  it("rejects non SHA256 fingerprints", () => {
    expectInvalid({
      host: "sftp.example.test",
      username: "deploy",
      root: "/export",
      password: "hunter2",
      hostKeyFingerprints: ["MD5:aa:bb"],
    });
  });

  it("requires exactly one authentication method", () => {
    expectInvalid({
      host: "sftp.example.test",
      username: "deploy",
      root: "/export",
      hostKeys: [TEST_HOST_KEY],
    });
    expectInvalid({
      host: "sftp.example.test",
      username: "deploy",
      root: "/export",
      password: "hunter2",
      passwordSecret: "sftp/password",
      hostKeys: [TEST_HOST_KEY],
    });
    expectInvalid({
      host: "sftp.example.test",
      username: "deploy",
      root: "/export",
      password: "hunter2",
      privateKey: "-----BEGIN OPENSSH PRIVATE KEY-----",
      hostKeys: [TEST_HOST_KEY],
    });
  });

  it("rejects a passphrase without private-key authentication", () => {
    expectInvalid({
      host: "sftp.example.test",
      username: "deploy",
      root: "/export",
      password: "hunter2",
      passphrase: "nope",
      hostKeys: [TEST_HOST_KEY],
    });
  });

  it("rejects a relative remote root", () => {
    expectInvalid({
      host: "sftp.example.test",
      username: "deploy",
      root: "export",
      password: "hunter2",
      hostKeys: [TEST_HOST_KEY],
    });
  });

  it("rejects unknown settings", () => {
    expectInvalid({
      host: "sftp.example.test",
      username: "deploy",
      root: "/export",
      password: "hunter2",
      hostKeys: [TEST_HOST_KEY],
      trustAnyHost: true,
    });
  });

  it("rejects an out-of-range port", () => {
    expectInvalid({
      host: "sftp.example.test",
      username: "deploy",
      root: "/export",
      password: "hunter2",
      port: 70_000,
      hostKeys: [TEST_HOST_KEY],
    });
  });

  it("exposes all known settings as JSON Schema", () => {
    const schema = sftpConfigValidator.toJsonSchema();
    const properties = schema.properties ?? {};
    for (const key of [
      "host",
      "port",
      "username",
      "root",
      "password",
      "passwordSecret",
      "privateKey",
      "privateKeySecret",
      "passphrase",
      "passphraseSecret",
      "hostKeys",
      "hostKeyFingerprints",
      "knownHostsFile",
      "knownHosts",
      "readyTimeoutMs",
      "followSymlinks",
      "includeHidden",
      "maxReadBytes",
      "maxListEntries",
    ]) {
      expect(properties[key], `missing ${key}`).toBeDefined();
    }
    expect(schema.required).toEqual(expect.arrayContaining(["host", "username", "root"]));
  });

  it("keeps two distinct trusted keys", () => {
    const config = sftpConfigSchema.parse({
      host: "sftp.example.test",
      username: "deploy",
      root: "/export",
      password: "hunter2",
      hostKeys: [TEST_HOST_KEY, OTHER_HOST_KEY],
    });
    expect(config.hostKeys).toHaveLength(2);
  });
});
