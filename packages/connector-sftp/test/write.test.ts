import type { OperationContext } from "@rake/connector-sdk";
import { type ConnectorInstance, RakeError } from "@rake/connector-sdk";
import { describe, expect, it } from "vitest";
import {
  deleteRemotePath,
  listRemoteFiles,
  readRemoteFile,
  createSftpConnector,
  type WriteResult,
  writeRemoteFile,
} from "../src/index.js";
import {
  createFakeServer,
  type FakeServerHandle,
  type FakeServerOptions,
} from "./fake-transport.js";
import { makeConfig, makeContext } from "./helpers.js";

const FILES = [
  { path: "/export/README.md", content: "hello" },
  { path: "/export/reports/q1.csv", content: "id,amount\n1,10\n" },
  { path: "/srv/secret.txt", content: "outside-root" },
] as const;

const SYMLINKS = [
  { path: "/export/link-inside", target: "README.md" },
  { path: "/export/dir-link", target: "/export/reports" },
  { path: "/export/out-dir-link", target: "/srv" },
  { path: "/export/dangling", target: "missing.txt" },
] as const;

function fixture(overrides: FakeServerOptions = {}): FakeServerOptions {
  return { files: FILES, symlinks: SYMLINKS, ...overrides };
}

async function expectCode(run: () => Promise<unknown>, code: string): Promise<RakeError> {
  try {
    await run();
  } catch (error) {
    expect(error).toBeInstanceOf(RakeError);
    const rakeError = error as RakeError;
    expect(rakeError.code).toBe(code);
    return rakeError;
  }
  throw new Error(`Expected rejection with ${code}`);
}

interface Setup {
  readonly fake: FakeServerHandle;
  readonly instance: ConnectorInstance;
  readonly context: OperationContext;
}

async function setup(
  configOverrides: Record<string, unknown> = {},
  serverOptions: FakeServerOptions = fixture(),
): Promise<Setup> {
  const fake = createFakeServer(serverOptions);
  const factory = createSftpConnector(fake.factory);
  const context = makeContext();
  const instance = await factory.create(makeConfig(configOverrides), context);
  await instance.connect(context);
  return { fake, instance, context };
}

async function readAll(
  instance: ConnectorInstance,
  input: Record<string, unknown>,
  context: OperationContext,
): Promise<Buffer> {
  const streamFn = instance.stream;
  if (streamFn === undefined) {
    throw new Error("SFTP connector must implement stream");
  }
  const chunks: Uint8Array[] = [];
  for await (const chunk of streamFn.call(instance, "read", input, context)) {
    chunks.push(chunk as Uint8Array);
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)));
}

function write(
  instance: ConnectorInstance,
  input: Record<string, unknown>,
  context: OperationContext,
): Promise<WriteResult> {
  return instance.execute("write", input, context) as Promise<WriteResult>;
}

describe("SFTP write and delete", () => {
  it("writes UTF-8 content and reads it back", async () => {
    const { instance, context } = await setup();
    const result = await write(
      instance,
      { path: "reports/new.csv", data: "id,amount\n9,90\n", createParents: true },
      context,
    );

    expect(result).toEqual({
      path: "reports/new.csv",
      bytesWritten: 15,
      created: true,
      overwritten: false,
    });
    await expect(readAll(instance, { path: "reports/new.csv" }, context)).resolves.toEqual(
      Buffer.from("id,amount\n9,90\n"),
    );
  });

  it("writes base64 content", async () => {
    const { instance, context } = await setup();
    const payload = Buffer.from([0, 1, 2, 255, 254]);
    const encoded = `${payload.toString("base64").slice(0, 4)} ${payload.toString("base64").slice(4)}`;

    await write(instance, { path: "blob.bin", data: encoded, encoding: "base64" }, context);
    await expect(readAll(instance, { path: "blob.bin" }, context)).resolves.toEqual(payload);
  });

  it("rejects invalid base64 before connecting to the transport", async () => {
    const { fake, instance, context } = await setup();
    await expectCode(
      () => write(instance, { path: "bad.bin", data: "not base64!", encoding: "base64" }, context),
      "RAKE_INVALID_INPUT",
    );
    expect(fake.transports[0]?.writeCount).toBe(0);
  });

  it("refuses to overwrite by default and honors overwrite: true", async () => {
    const { instance, context } = await setup();
    const error = await expectCode(
      () => write(instance, { path: "README.md", data: "changed" }, context),
      "RAKE_OPERATION_FAILED",
    );
    expect(error.context).toMatchObject({ path: "README.md", reason: "exists" });

    const result = await write(
      instance,
      { path: "README.md", data: "changed", overwrite: true },
      context,
    );
    expect(result).toMatchObject({ created: false, overwritten: true });
    await expect(readAll(instance, { path: "README.md" }, context)).resolves.toEqual(
      Buffer.from("changed"),
    );
  });

  it("supports non-atomic writes", async () => {
    const { instance, context } = await setup();
    await write(instance, { path: "plain.txt", data: "plain", atomic: false }, context);
    await expect(readAll(instance, { path: "plain.txt" }, context)).resolves.toEqual(
      Buffer.from("plain"),
    );
  });

  it("requires the parent directory unless createParents is set", async () => {
    const { instance, context } = await setup();
    await expectCode(
      () => write(instance, { path: "missing/child.txt", data: "x" }, context),
      "RAKE_OPERATION_FAILED",
    );
    await write(instance, { path: "missing/child.txt", data: "x", createParents: true }, context);
    await expect(readAll(instance, { path: "missing/child.txt" }, context)).resolves.toEqual(
      Buffer.from("x"),
    );
  });

  it("rejects traversal, outside-root absolute paths, and writing to the root", async () => {
    const { instance, context } = await setup();
    await expectCode(
      () => write(instance, { path: "../escape.txt", data: "x" }, context),
      "RAKE_PATH_ESCAPE",
    );
    await expectCode(
      () => write(instance, { path: "/srv/escape.txt", data: "x" }, context),
      "RAKE_PATH_ESCAPE",
    );
    await expectCode(
      () => write(instance, { path: ".", data: "x" }, context),
      "RAKE_INVALID_INPUT",
    );
  });

  it("enforces maxWriteBytes", async () => {
    const { instance, context } = await setup({ maxWriteBytes: 4 });
    await expectCode(
      () => write(instance, { path: "big.txt", data: "12345" }, context),
      "RAKE_LIMIT_EXCEEDED",
    );
  });

  it("refuses to write through symlinked directories according to policy", async () => {
    const strict = await setup();
    await expectCode(
      () => write(strict.instance, { path: "out-dir-link/new.txt", data: "x" }, strict.context),
      "RAKE_SYMLINK_REJECTED",
    );

    const permissive = await setup({ followSymlinks: true });
    await expectCode(
      () =>
        write(permissive.instance, { path: "out-dir-link/new.txt", data: "x" }, permissive.context),
      "RAKE_SYMLINK_REJECTED",
    );
  });

  it("allows a symlinked parent that stays inside the root", async () => {
    const { instance, context } = await setup({ followSymlinks: true });
    const result = await write(instance, { path: "dir-link/inside.txt", data: "inside" }, context);
    expect(result.path).toBe("dir-link/inside.txt");
    await expect(readAll(instance, { path: "reports/inside.txt" }, context)).resolves.toEqual(
      Buffer.from("inside"),
    );
  });

  it("reports an unresolvable symlink target as an operation failure", async () => {
    const { instance, context } = await setup({ followSymlinks: true });
    await expectCode(
      () => write(instance, { path: "dangling", data: "x" }, context),
      "RAKE_OPERATION_FAILED",
    );
  });

  it("reports abort before writing", async () => {
    const controller = new AbortController();
    const fake = createFakeServer(fixture());
    const factory = createSftpConnector(fake.factory);
    const context = makeContext({ signal: controller.signal });
    const instance = await factory.create(makeConfig(), context);
    await instance.connect(context);
    controller.abort();

    await expectCode(
      () => write(instance, { path: "aborted.txt", data: "x" }, context),
      "RAKE_ABORTED",
    );
    expect(fake.transports[0]?.writeCount).toBe(0);
  });

  it("deletes files, empty directories, and recursive trees", async () => {
    const { instance, context } = await setup();
    await write(instance, { path: "file.txt", data: "x" }, context);
    await write(instance, { path: "tree/one.txt", data: "1", createParents: true }, context);
    await write(instance, { path: "tree/nested/two.txt", data: "2", createParents: true }, context);

    await expect(instance.execute("delete", { path: "file.txt" }, context)).resolves.toEqual({
      path: "file.txt",
      deleted: true,
    });

    await expectCode(
      () => instance.execute("delete", { path: "tree" }, context),
      "RAKE_OPERATION_FAILED",
    );

    await expect(
      instance.execute("delete", { path: "tree", recursive: true }, context),
    ).resolves.toEqual({ path: "tree", deleted: true });

    await expectCode(
      () => instance.execute("stat", { path: "tree" }, context),
      "RAKE_OPERATION_FAILED",
    );
  });

  it("honors missingOk and refuses to delete the configured root", async () => {
    const { instance, context } = await setup();
    await expect(
      instance.execute("delete", { path: "missing.txt", missingOk: true }, context),
    ).resolves.toEqual({ path: "missing.txt", deleted: false });

    await expectCode(
      () => instance.execute("delete", { path: "." }, context),
      "RAKE_INVALID_INPUT",
    );
  });

  it("unlinks a symlink without deleting its target", async () => {
    const { instance, context } = await setup({ followSymlinks: true });
    await instance.execute("delete", { path: "link-inside" }, context);
    await expect(readAll(instance, { path: "README.md" }, context)).resolves.toEqual(
      Buffer.from("hello"),
    );
  });

  it("enforces maxDeleteEntries", async () => {
    const { instance, context } = await setup({ maxDeleteEntries: 1 });
    await write(instance, { path: "a/one.txt", data: "1", createParents: true }, context);
    await write(instance, { path: "a/two.txt", data: "2" }, context);

    await expectCode(
      () => instance.execute("delete", { path: "a", recursive: true }, context),
      "RAKE_LIMIT_EXCEEDED",
    );
  });

  it("exposes typed write, read, list, and delete helpers", async () => {
    const { instance, context } = await setup();
    const invoker = {
      execute: (operation: string, input: unknown, options?: { signal?: AbortSignal }) =>
        instance.execute(operation, input, {
          ...context,
          ...(options?.signal === undefined ? {} : { signal: options.signal }),
        }),
      stream: (operation: string, input: unknown) => {
        const streamFn = instance.stream;
        if (streamFn === undefined) {
          throw new Error("SFTP connector must implement stream");
        }
        return streamFn.call(instance, operation, input, context);
      },
    };

    await writeRemoteFile(invoker, { path: "helper.txt", data: "typed" });
    const chunks: Uint8Array[] = [];
    for await (const chunk of readRemoteFile(invoker, { path: "helper.txt" })) {
      chunks.push(chunk);
    }
    expect(Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString()).toBe("typed");
    const listing = await listRemoteFiles(invoker);
    expect(listing.entries.map((entry) => entry.path)).toContain("helper.txt");
    await deleteRemotePath(invoker, { path: "helper.txt" });
  });
});
