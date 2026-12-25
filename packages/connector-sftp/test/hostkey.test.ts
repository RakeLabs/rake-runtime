import { createHash, createHmac } from "node:crypto";
import { RakeError } from "@rake/connector-sdk";
import { describe, expect, it } from "vitest";
import {
  assertValidHostKeyConfig,
  collectHostKeyIssues,
  createHostKeyVerifier,
  knownHostsEntryMatches,
  normalizeSha256Fingerprint,
  parseKnownHostsEntry,
  parseOpenSshHostKey,
  sha256Fingerprint,
} from "../src/hostkey.js";
import { OTHER_HOST_KEY, TEST_HOST_KEY } from "./helpers.js";

const KEY_BLOB = Buffer.from("fake-host-key-material");
const OTHER_BLOB = Buffer.from("other-host-key-material");
const TEST_HOST = "sftp.example.test";

function fingerprintOf(key: Buffer): string {
  return `SHA256:${createHash("sha256").update(key).digest("base64").replace(/=+$/, "")}`;
}

function hashedHost(value: string): string {
  const salt = Buffer.from("test-salt");
  const hash = createHmac("sha1", salt).update(value).digest("base64");
  return `|1|${salt.toString("base64")}|${hash}`;
}

function entry(patterns: string, keyLine = TEST_HOST_KEY) {
  const parsed = parseKnownHostsEntry(`${patterns} ${keyLine}`);
  if (parsed === undefined) {
    throw new Error("expected a parsed known_hosts entry");
  }
  return parsed;
}

describe("parseOpenSshHostKey", () => {
  it("extracts the raw key blob from an OpenSSH line", () => {
    const parsed = parseOpenSshHostKey(TEST_HOST_KEY);
    expect(parsed).toBeDefined();
    expect(parsed?.equals(KEY_BLOB)).toBe(true);
  });

  it("tolerates comments and extra whitespace", () => {
    const parsed = parseOpenSshHostKey(`  ssh-ed25519   ${KEY_BLOB.toString("base64")}   note`);
    expect(parsed?.equals(KEY_BLOB)).toBe(true);
  });

  it("rejects unsupported key types", () => {
    expect(parseOpenSshHostKey(`ssh-unknown ${KEY_BLOB.toString("base64")}`)).toBeUndefined();
  });

  it("rejects malformed base64", () => {
    expect(parseOpenSshHostKey("ssh-ed25519 not-base64!!")).toBeUndefined();
    expect(parseOpenSshHostKey("ssh-ed25519")).toBeUndefined();
    expect(parseOpenSshHostKey("")).toBeUndefined();
  });
});

describe("SHA256 fingerprints", () => {
  it("computes the OpenSSH form without padding", () => {
    const fingerprint = sha256Fingerprint(KEY_BLOB);
    expect(fingerprint).toBe(fingerprintOf(KEY_BLOB));
    expect(fingerprint.endsWith("=")).toBe(false);
  });

  it("normalizes padded and unpadded fingerprints", () => {
    const padded = `SHA256:${createHash("sha256").update(KEY_BLOB).digest("base64")}`;
    expect(normalizeSha256Fingerprint(padded)).toBe(fingerprintOf(KEY_BLOB));
    expect(normalizeSha256Fingerprint(padded.replace(/=+$/, ""))).toBe(fingerprintOf(KEY_BLOB));
  });

  it("rejects non-SHA256 fingerprints", () => {
    expect(normalizeSha256Fingerprint("MD5:aa:bb:cc")).toBeUndefined();
    expect(normalizeSha256Fingerprint("SHA256:not base64!")).toBeUndefined();
  });
});

describe("host-key configuration validation", () => {
  it("requires at least one trusted key or fingerprint", () => {
    const issues = collectHostKeyIssues({});
    expect(issues).toHaveLength(1);
    expect(issues[0]).toContain("cannot be disabled");
  });

  it("reports every malformed entry", () => {
    const issues = collectHostKeyIssues({
      hostKeys: ["ssh-ed25519 !!!", TEST_HOST_KEY],
      hostKeyFingerprints: ["MD5:aa"],
    });
    expect(issues).toHaveLength(2);
  });

  it("accepts valid material", () => {
    expect(
      collectHostKeyIssues({
        hostKeys: [TEST_HOST_KEY],
        hostKeyFingerprints: [fingerprintOf(KEY_BLOB)],
      }),
    ).toHaveLength(0);
  });

  it("throws a configuration error for invalid material", () => {
    try {
      assertValidHostKeyConfig({});
      expect.unreachable("expected a throw");
    } catch (error) {
      expect(error).toBeInstanceOf(RakeError);
      const rakeError = error as RakeError;
      expect(rakeError.code).toBe("RAKE_CONFIG_INVALID");
      expect(Array.isArray(rakeError.context.issues)).toBe(true);
    }
  });
});

describe("known_hosts parsing and matching", () => {
  it("parses plain, wildcard, negated, and marker entries", () => {
    const plain = entry("sftp.example.test");
    expect(plain.marker).toBeUndefined();
    expect(plain.patterns).toEqual(["sftp.example.test"]);
    expect(plain.key.equals(KEY_BLOB)).toBe(true);

    const wildcard = entry("*.example.test,!bad.example.test");
    expect(wildcard.patterns).toEqual(["*.example.test", "!bad.example.test"]);

    expect(parseKnownHostsEntry(`@revoked sftp.example.test ${TEST_HOST_KEY}`)?.marker).toBe(
      "@revoked",
    );
    expect(parseKnownHostsEntry(`@cert-authority sftp.example.test ${TEST_HOST_KEY}`)?.marker).toBe(
      "@cert-authority",
    );
  });

  it("ignores comments, blanks, unknown markers, and malformed lines", () => {
    expect(parseKnownHostsEntry("")).toBeUndefined();
    expect(parseKnownHostsEntry("   ")).toBeUndefined();
    expect(parseKnownHostsEntry("# comment")).toBeUndefined();
    expect(parseKnownHostsEntry(`@unknown host ${TEST_HOST_KEY}`)).toBeUndefined();
    expect(parseKnownHostsEntry("host ssh-ed25519 not-base64!!")).toBeUndefined();
    expect(parseKnownHostsEntry("host ssh-ed25519")).toBeUndefined();
  });

  it("matches exact hosts, wildcards, negations, and ports", () => {
    expect(knownHostsEntryMatches(entry(TEST_HOST), TEST_HOST)).toBe(true);
    expect(knownHostsEntryMatches(entry("*.example.test"), TEST_HOST)).toBe(true);
    expect(knownHostsEntryMatches(entry("sftp.???????.test"), TEST_HOST)).toBe(true);
    expect(knownHostsEntryMatches(entry("other.example.test"), TEST_HOST)).toBe(false);
    expect(
      knownHostsEntryMatches(entry("*.example.test,!bad.example.test"), "bad.example.test"),
    ).toBe(false);
    expect(
      knownHostsEntryMatches(entry("*.example.test,!bad.example.test"), "good.example.test"),
    ).toBe(true);

    expect(knownHostsEntryMatches(entry(`[${TEST_HOST}]:2222`), TEST_HOST, 2222)).toBe(true);
    expect(knownHostsEntryMatches(entry(TEST_HOST), TEST_HOST, 2222)).toBe(false);
    expect(knownHostsEntryMatches(entry(`[${TEST_HOST}]:2222`), TEST_HOST, 22)).toBe(false);
  });

  it("matches hashed host names", () => {
    expect(knownHostsEntryMatches(entry(hashedHost(TEST_HOST)), TEST_HOST)).toBe(true);
    expect(knownHostsEntryMatches(entry(hashedHost("other.example.test")), TEST_HOST)).toBe(false);
    expect(knownHostsEntryMatches(entry(hashedHost(`[${TEST_HOST}]:2222`)), TEST_HOST, 2222)).toBe(
      true,
    );
  });

  it("accepts a matching known_hosts key only for the configured host", () => {
    const verify = createHostKeyVerifier({
      host: TEST_HOST,
      port: 22,
      knownHosts: [`${TEST_HOST} ${TEST_HOST_KEY}`],
    });
    expect(verify(KEY_BLOB)).toBe(true);

    const wrongHost = createHostKeyVerifier({
      host: "other.example.test",
      port: 22,
      knownHosts: [`${TEST_HOST} ${TEST_HOST_KEY}`],
    });
    expect(wrongHost(KEY_BLOB)).toBe(false);
  });

  it("rejects a key revoked by a matching entry even when also trusted", () => {
    const verify = createHostKeyVerifier({
      host: TEST_HOST,
      port: 22,
      hostKeys: [TEST_HOST_KEY],
      knownHosts: [`${TEST_HOST} ${TEST_HOST_KEY}`, `@revoked ${TEST_HOST} ${OTHER_HOST_KEY}`],
    });
    expect(verify(KEY_BLOB)).toBe(true);
    expect(verify(OTHER_BLOB)).toBe(false);
  });

  it("does not trust a matching @cert-authority key as a host key", () => {
    const verify = createHostKeyVerifier({
      host: TEST_HOST,
      port: 22,
      knownHosts: [`@cert-authority ${TEST_HOST} ${TEST_HOST_KEY}`],
    });
    expect(verify(KEY_BLOB)).toBe(false);
  });

  it("validates inline known_hosts material but defers file contents to connect", () => {
    expect(collectHostKeyIssues({ knownHosts: [`${TEST_HOST} ${TEST_HOST_KEY}`] })).toHaveLength(0);
    expect(collectHostKeyIssues({ knownHostsFile: "C:/keys/known_hosts" })).toHaveLength(0);

    const issues = collectHostKeyIssues({ knownHosts: ["not a known_hosts line"] });
    expect(issues.some((issue) => issue.includes("knownHosts[0]"))).toBe(true);

    expect(collectHostKeyIssues({ knownHosts: ["# comments only"] })).toHaveLength(1);
  });
});

describe("createHostKeyVerifier", () => {
  it("accepts an exactly matching OpenSSH key", () => {
    const verify = createHostKeyVerifier({ hostKeys: [TEST_HOST_KEY] });
    expect(verify(KEY_BLOB)).toBe(true);
  });

  it("rejects a different key", () => {
    const verify = createHostKeyVerifier({ hostKeys: [TEST_HOST_KEY] });
    expect(verify(Buffer.from("other-host-key-material"))).toBe(false);
  });

  it("accepts a matching SHA256 fingerprint", () => {
    const verify = createHostKeyVerifier({ hostKeyFingerprints: [fingerprintOf(KEY_BLOB)] });
    expect(verify(KEY_BLOB)).toBe(true);
    expect(verify(Buffer.from("something-else"))).toBe(false);
  });

  it("never accepts a key when no material is configured", () => {
    const verify = createHostKeyVerifier({});
    expect(verify(KEY_BLOB)).toBe(false);
  });

  it("accepts a key trusted through either configured key", () => {
    const verify = createHostKeyVerifier({ hostKeys: [TEST_HOST_KEY, OTHER_HOST_KEY] });
    expect(verify(KEY_BLOB)).toBe(true);
    expect(verify(Buffer.from("other-host-key-material"))).toBe(true);
  });
});
