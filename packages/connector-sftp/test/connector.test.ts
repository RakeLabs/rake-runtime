import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { OperationContext } from "@rake/connector-sdk";
import { type ConnectorInstance, RakeError, runConnectorConformance } from "@rake/connector-sdk";
import { describe, expect, it } from "vitest";
import { createSftpConnector } from "../src/index.js";
import {
  createFakeServer,
  type FakeServerHandle,
  type FakeServerOptions,
} from "./fake-transport.js";
import { makeConfig, makeContext, TEST_HOST_KEY } from "./helpers.js";

const FILES = [
  { path: "/export/README.md", content: "hello" },
  { path: "/export/empty.txt", content: "" },
  { path: "/export/reports/q1.csv", content: "id,amount\n1,10\n2,20\n" },
  { path: "/export/reports/q2.csv", content: "id,amount\n3,30\n" },
  { path: "/export/.secret", content: "hidden" },
  { path: "/export/nested/deep/file.txt", content: "deep" },
  { path: "/srv/secret.txt", content: "outside-root" },
] as const;

const SYMLINKS = [
  { path: "/export/link-inside", target: "README.md" },
  { path: "/export/link-outside", target: "/srv/secret.txt" },
  { path: "/export/dir-link", target: "/export/reports" },
  { path: "/export/out-dir-link", target: "/srv" },
] as const;

function fixture(overrides: FakeServerOptions = {}): FakeServerOptions {
  return { files: FILES, symlinks: SYMLINKS, ...overrides };
}

async function expectCode(run: () => Promise<unknown>, code: string): Promise<void> {
  try {
    await run();
  } catch (error) {
    expect(error).toBeInstanceOf(RakeError);
    expect((error as RakeError).code).toBe(code);
    return;
  }
  throw new Error(`Expected rejection with ${code}`);
}

function expectSyncCode(run: () => unknown, code: string): void {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(RakeError);
    expect((error as RakeError).code).toBe(code);
    return;
  }
  throw new Error(`Expected throw with ${code}`);
}

interface Setup {
  readonly fake: FakeServerHandle;
  readonly instance: ConnectorInstance;
  readonly context: OperationContext;
}

async function setup(
  configOverrides: Record<string, unknown> = {},
  serverOptions: FakeServerOptions = fixture(),
  context: OperationContext = makeContext(),
): Promise<Setup> {
  const fake = createFakeServer(serverOptions);
  const factory = createSftpConnector(fake.factory);
  const instance = await factory.create(makeConfig(configOverrides), context);
  await instance.connect(context);
  return { fake, instance, context };
}

async function readAll(stream: AsyncIterable<unknown> | undefined): Promise<Buffer> {
  if (stream === undefined) {
    throw new Error("connector does not implement streaming");
  }
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.from(chunk as Uint8Array));
  }
  return Buffer.concat(chunks);
}

describe("SFTP connector conformance", () => {
  it("passes the SDK conformance kit against a fake transport", async () => {
    const fake = createFakeServer(fixture());
    const report = await runConnectorConformance(createSftpConnector(fake.factory), {
      createConfig: () => makeConfig(),
      invalidConfigs: [
        { host: "h", username: "u", root: "/export", password: "p" },
        { host: "h", username: "u", root: "/export", hostKeys: [TEST_HOST_KEY] },
      ],
      exercise: async (instance, context) => {
        const operationContext: OperationContext = {
          ...context,
          operation: "list",
          deadline: undefined,
        };
        const listed = (await instance.execute("list", {}, operationContext)) as {
          readonly entries: readonly { readonly path: string }[];
        };
        if (listed.entries.length === 0) {
          throw new Error("expected at least one entry");
        }
        const text = await readAll(
          instance.stream?.("read", { path: "README.md" }, operationContext),
        );
        if (text.toString("utf8") !== "hello") {
          throw new Error("unexpected read result");
        }

        const written = (await instance.execute(
          "write",
          { path: "conformance/new.txt", data: "roundtrip", createParents: true },
          operationContext,
        )) as { readonly bytesWritten: number };
        if (written.bytesWritten !== 9) {
          throw new Error("unexpected write result");
        }
        const roundtrip = await readAll(
          instance.stream?.("read", { path: "conformance/new.txt" }, operationContext),
        );
        if (roundtrip.toString("utf8") !== "roundtrip") {
          throw new Error("unexpected roundtrip result");
        }
        await instance.execute(
          "delete",
          { path: "conformance", recursive: true },
          operationContext,
        );
      },
    });

    expect(report.checks.filter((check) => !check.passed)).toEqual([]);
    expect(report.passed).toBe(true);
  });
});

describe("SFTP list", () => {
  it("lists direct children with relative POSIX paths and metadata", async () => {
    const { instance, context } = await setup();
    const result = (await instance.execute("list", {}, context)) as {
      readonly path: string;
      readonly entries: readonly {
        readonly name: string;
        readonly path: string;
        readonly type: string;
        readonly size: number;
        readonly modifiedAt: string;
      }[];
    };

    expect(result.path).toBe(".");
    const paths = result.entries.map((entry) => entry.path).sort();
    expect(paths).toEqual(
      [
        "README.md",
        "dir-link",
        "empty.txt",
        "link-inside",
        "link-outside",
        "nested",
        "out-dir-link",
        "reports",
      ].sort(),
    );
    expect(paths).not.toContain(".secret");

    const readme = result.entries.find((entry) => entry.path === "README.md");
    expect(readme).toEqual({
      name: "README.md",
      path: "README.md",
      type: "file",
      size: 5,
      modifiedAt: "2026-01-02T03:04:05.000Z",
    });
    expect(result.entries.find((entry) => entry.path === "dir-link")?.type).toBe("symlink");
    expect(result.entries.find((entry) => entry.path === "reports")?.type).toBe("directory");
  });

  it("includes hidden entries when requested", async () => {
    const { instance, context } = await setup();
    const result = (await instance.execute("list", { includeHidden: true }, context)) as {
      readonly entries: readonly { readonly path: string }[];
    };
    expect(result.entries.map((entry) => entry.path)).toContain(".secret");
  });

  it("walks recursively and skips symlinked directories by default", async () => {
    const { instance, context } = await setup();
    const result = (await instance.execute("list", { recursive: true }, context)) as {
      readonly entries: readonly { readonly path: string }[];
    };
    const paths = result.entries.map((entry) => entry.path);
    expect(paths).toContain("reports/q1.csv");
    expect(paths).toContain("nested/deep/file.txt");
    expect(paths).not.toContain("dir-link/q1.csv");
    expect(paths).not.toContain("out-dir-link/secret.txt");
  });

  it("descends into symlinked directories that stay inside the root", async () => {
    const { instance, context } = await setup({ followSymlinks: true });
    const result = (await instance.execute("list", { recursive: true }, context)) as {
      readonly entries: readonly { readonly path: string }[];
    };
    const paths = result.entries.map((entry) => entry.path);
    expect(paths).toContain("reports/q1.csv");
    expect(paths).not.toContain("out-dir-link/secret.txt");
    expect(paths.some((entry) => entry.endsWith("q1.csv") && entry !== "reports/q1.csv")).toBe(
      false,
    );
  });

  it("returns a single entry when the path is a file", async () => {
    const { instance, context } = await setup();
    const result = (await instance.execute("list", { path: "README.md" }, context)) as {
      readonly entries: readonly { readonly path: string }[];
    };
    expect(result.entries).toHaveLength(1);
    expect(result.entries[0]?.path).toBe("README.md");
  });

  it("rejects path traversal and null bytes", async () => {
    const { instance, context } = await setup();
    await expectCode(
      () => instance.execute("list", { path: "../etc" }, context),
      "RAKE_PATH_ESCAPE",
    );
    await expectCode(() => instance.execute("list", { path: "a\0b" }, context), "RAKE_PATH_ESCAPE");
  });

  it("reports a missing path as an operation failure", async () => {
    const { instance, context } = await setup();
    await expectCode(
      () => instance.execute("list", { path: "missing" }, context),
      "RAKE_OPERATION_FAILED",
    );
  });

  it("enforces maxListEntries", async () => {
    const { instance, context } = await setup({ maxListEntries: 2 });
    await expectCode(
      () => instance.execute("list", { recursive: true }, context),
      "RAKE_LIMIT_EXCEEDED",
    );
  });

  it("rejects invalid operation input", async () => {
    const { instance, context } = await setup();
    await expectCode(() => instance.execute("list", { path: 42 }, context), "RAKE_INVALID_INPUT");
  });

  it("rejects unknown operations", async () => {
    const { instance, context } = await setup();
    await expectCode(() => instance.execute("remove", {}, context), "RAKE_OPERATION_UNSUPPORTED");
    expectSyncCode(() => instance.stream?.("append", {}, context), "RAKE_OPERATION_UNSUPPORTED");
  });
});

describe("SFTP stat", () => {
  it("returns metadata including POSIX mode", async () => {
    const { instance, context } = await setup();
    const result = (await instance.execute("stat", { path: "reports" }, context)) as {
      readonly type: string;
      readonly mode: number;
    };
    expect(result.type).toBe("directory");
    expect(result.mode).toBe(0o040755);
  });

  it("rejects symlinks unless following is enabled", async () => {
    const { instance, context } = await setup();
    await expectCode(
      () => instance.execute("stat", { path: "link-inside" }, context),
      "RAKE_SYMLINK_REJECTED",
    );
  });

  it("follows an in-root symlink when enabled", async () => {
    const { instance, context } = await setup({ followSymlinks: true });
    const result = (await instance.execute("stat", { path: "link-inside" }, context)) as {
      readonly type: string;
      readonly size: number;
    };
    expect(result.type).toBe("file");
    expect(result.size).toBe(5);
  });

  it("rejects a symlink that escapes the root even when following is enabled", async () => {
    const { instance, context } = await setup({ followSymlinks: true });
    await expectCode(
      () => instance.execute("stat", { path: "link-outside" }, context),
      "RAKE_SYMLINK_REJECTED",
    );
  });

  it("reports a missing path as an operation failure", async () => {
    const { instance, context } = await setup();
    await expectCode(
      () => instance.execute("stat", { path: "nope" }, context),
      "RAKE_OPERATION_FAILED",
    );
  });
});

describe("SFTP read", () => {
  it("streams a whole file", async () => {
    const { instance, context } = await setup();
    const stream = instance.stream?.("read", { path: "reports/q1.csv" }, context);
    expect(stream).toBeDefined();
    const text = (await readAll(stream)).toString("utf8");
    expect(text).toBe("id,amount\n1,10\n2,20\n");
  });

  it("honours an inclusive byte range", async () => {
    const { instance, context } = await setup();
    const stream = instance.stream?.("read", { path: "README.md", start: 1, end: 3 }, context);
    expect((await readAll(stream)).toString("utf8")).toBe("ell");
  });

  it("does not open a stream for an empty range", async () => {
    const { fake, instance, context } = await setup();
    const stream = instance.stream?.("read", { path: "empty.txt" }, context);
    expect((await readAll(stream)).byteLength).toBe(0);
    expect(fake.transports[0]?.readCount).toBe(0);
  });

  it("returns no bytes when the start offset is beyond EOF", async () => {
    const { instance, context } = await setup();
    const stream = instance.stream?.("read", { path: "README.md", start: 500 }, context);
    expect((await readAll(stream)).byteLength).toBe(0);
  });

  it("rejects an inverted range", async () => {
    const { instance, context } = await setup();
    await expectCode(async () => {
      await readAll(instance.stream?.("read", { path: "README.md", start: 4, end: 2 }, context));
    }, "RAKE_INVALID_INPUT");
  });

  it("enforces maxReadBytes from the configured bound", async () => {
    const { instance, context } = await setup({ maxReadBytes: 4 });
    await expectCode(async () => {
      await readAll(instance.stream?.("read", { path: "reports/q1.csv" }, context));
    }, "RAKE_LIMIT_EXCEEDED");
  });

  it("refuses to read a directory", async () => {
    const { instance, context } = await setup();
    await expectCode(async () => {
      await readAll(instance.stream?.("read", { path: "reports" }, context));
    }, "RAKE_OPERATION_FAILED");
  });

  it("refuses to read a missing file", async () => {
    const { instance, context } = await setup();
    await expectCode(async () => {
      await readAll(instance.stream?.("read", { path: "nope" }, context));
    }, "RAKE_OPERATION_FAILED");
  });

  it("rejects symlinks unless following is enabled", async () => {
    const { instance, context } = await setup();
    await expectCode(async () => {
      await readAll(instance.stream?.("read", { path: "link-inside" }, context));
    }, "RAKE_SYMLINK_REJECTED");
  });

  it("fails a read that ends before the requested range", async () => {
    const { instance, context } = await setup({}, fixture({ truncateReads: 4 }));
    await expectCode(async () => {
      await readAll(instance.stream?.("read", { path: "reports/q1.csv" }, context));
    }, "RAKE_OPERATION_FAILED");
  });

  it("aborts a read that is cancelled mid-stream", async () => {
    const controller = new AbortController();
    const { instance, context } = await setup(
      {},
      fixture(),
      makeContext({ signal: controller.signal }),
    );
    const stream = instance.stream?.("read", { path: "reports/q1.csv" }, context);
    if (stream === undefined) {
      throw new Error("connector does not implement streaming");
    }
    const iterator = stream[Symbol.asyncIterator]();
    const first = await iterator.next();
    expect(first.done).toBe(false);
    controller.abort();
    await expect(iterator.next()).rejects.toMatchObject({ code: "RAKE_ABORTED" });
    await iterator.return?.();
  });

  it("rejects a read that starts already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const { instance, context } = await setup(
      {},
      fixture(),
      makeContext({ signal: controller.signal }),
    );
    await expectCode(async () => {
      await readAll(instance.stream?.("read", { path: "README.md" }, context));
    }, "RAKE_ABORTED");
  });
});

describe("SFTP lifecycle and credentials", () => {
  it("resolves a password reference into the transport connection", async () => {
    const context = makeContext({ secrets: { "sftp/password": "s3cret-value" } });
    const { fake } = await setup(
      { password: undefined, passwordSecret: "sftp/password" },
      fixture(),
      context,
    );
    expect(fake.connectOptions[0]?.password).toBe("s3cret-value");
  });

  it("fails closed when the secret provider cannot resolve a reference", async () => {
    const fake = createFakeServer(fixture());
    const factory = createSftpConnector(fake.factory);
    const context = makeContext();
    const instance = await factory.create(
      makeConfig({ password: undefined, passwordSecret: "sftp/missing" }),
      context,
    );
    await expectCode(() => instance.connect(context), "RAKE_CONNECTION_FAILED");
    expect(fake.transports).toHaveLength(0);
  });

  it("wraps connection failures and closes the transport", async () => {
    const fake = createFakeServer(fixture({ failConnect: new Error("handshake failed") }));
    const factory = createSftpConnector(fake.factory);
    const context = makeContext();
    const instance = await factory.create(makeConfig(), context);
    await expectCode(() => instance.connect(context), "RAKE_CONNECTION_FAILED");
    expect(fake.transports[0]?.closeCount).toBe(1);
    expect((await instance.healthCheck(context)).status).toBe("unhealthy");
  });

  it("rejects a root that is not a directory", async () => {
    const fake = createFakeServer(fixture());
    const factory = createSftpConnector(fake.factory);
    const context = makeContext();
    const instance = await factory.create(makeConfig({ root: "/export/README.md" }), context);
    await expectCode(() => instance.connect(context), "RAKE_CONFIG_INVALID");
    expect(fake.transports[0]?.closeCount).toBe(1);
  });

  it("rejects a root that does not exist", async () => {
    const fake = createFakeServer(fixture());
    const factory = createSftpConnector(fake.factory);
    const context = makeContext();
    const instance = await factory.create(makeConfig({ root: "/missing" }), context);
    await expectCode(() => instance.connect(context), "RAKE_CONNECTION_FAILED");
  });

  it("reports health and is idempotent on close", async () => {
    const { fake, instance, context } = await setup();
    expect((await instance.healthCheck(context)).status).toBe("healthy");
    await instance.close();
    await instance.close();
    expect(fake.transports[0]?.closeCount).toBe(1);
    expect((await instance.healthCheck(context)).status).toBe("unhealthy");
  });

  it("fails operations before connect", async () => {
    const fake = createFakeServer(fixture());
    const factory = createSftpConnector(fake.factory);
    const context = makeContext();
    const instance = await factory.create(makeConfig(), context);
    await expectCode(() => instance.execute("list", {}, context), "RAKE_CONNECTION_FAILED");
  });

  it("passes a fail-closed host-key verifier to the transport", async () => {
    const { fake } = await setup();
    const verifier = fake.connectOptions[0]?.hostVerifier;
    expect(verifier).toBeDefined();
    expect(verifier?.(Buffer.from("fake-host-key-material"))).toBe(true);
    expect(verifier?.(Buffer.from("a-different-host-key"))).toBe(false);
  });

  it("trusts a key loaded from a known_hosts file", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "rake-sftp-known-hosts-"));
    try {
      const file = path.join(directory, "known_hosts");
      await writeFile(file, `sftp.example.test ${TEST_HOST_KEY}\n`, "utf8");
      const { fake } = await setup({ hostKeys: undefined, knownHostsFile: file });
      const verifier = fake.connectOptions[0]?.hostVerifier;
      expect(verifier?.(Buffer.from("fake-host-key-material"))).toBe(true);
      expect(verifier?.(Buffer.from("other-host-key-material"))).toBe(false);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("honours a @revoked entry loaded from known_hosts", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "rake-sftp-known-hosts-"));
    try {
      const file = path.join(directory, "known_hosts");
      await writeFile(
        file,
        `sftp.example.test ${TEST_HOST_KEY}\n@revoked sftp.example.test ${TEST_HOST_KEY}\n`,
        "utf8",
      );
      const { fake } = await setup({ hostKeys: undefined, knownHostsFile: file });
      expect(fake.connectOptions[0]?.hostVerifier?.(Buffer.from("fake-host-key-material"))).toBe(
        false,
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("fails closed when a known_hosts file is missing", async () => {
    const fake = createFakeServer(fixture());
    const factory = createSftpConnector(fake.factory);
    const context = makeContext();
    const missing = path.join(tmpdir(), `rake-missing-known-hosts-${String(process.pid)}`);
    const instance = await factory.create(
      makeConfig({ hostKeys: undefined, knownHostsFile: missing }),
      context,
    );
    await expectCode(() => instance.connect(context), "RAKE_CONNECTION_FAILED");
    expect(fake.connectOptions).toHaveLength(0);
  });

  it("rejects an oversized known_hosts file", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "rake-sftp-known-hosts-"));
    try {
      const file = path.join(directory, "known_hosts");
      await writeFile(file, Buffer.alloc(1024 * 1024 + 1, 0x61));
      const fake = createFakeServer(fixture());
      const factory = createSftpConnector(fake.factory);
      const context = makeContext();
      const instance = await factory.create(
        makeConfig({ hostKeys: undefined, knownHostsFile: file }),
        context,
      );
      await expectCode(() => instance.connect(context), "RAKE_CONFIG_INVALID");
      expect(fake.connectOptions).toHaveLength(0);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("never logs credentials", async () => {
    const logged: string[] = [];
    const logger = {
      debug: (message: string) => logged.push(message),
      info: (message: string) => logged.push(message),
      warn: (message: string) => logged.push(message),
      error: (message: string) => logged.push(message),
    };
    const fake = createFakeServer(fixture());
    const factory = createSftpConnector(fake.factory);
    const context = { ...makeContext(), logger };
    const instance = await factory.create(
      makeConfig({ password: "super-secret-password" }),
      context,
    );
    await instance.connect(context);
    await instance.close();
    expect(logged.join("\n")).not.toContain("super-secret-password");
  });
});
