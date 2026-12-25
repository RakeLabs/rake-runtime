import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  type ConnectorContext,
  type ConnectorInstance,
  type OperationContext,
  RakeError,
} from "@rake/connector-sdk";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  deletePath,
  filesystemConnector,
  type ListResult,
  type WriteResult,
  writeFile,
} from "../src/index.js";

function baseContext(signal: AbortSignal): ConnectorContext {
  return {
    sourceName: "test",
    signal,
    logger: {
      debug: () => {},
      info: () => {},
      warn: () => {},
      error: () => {},
    },
    secrets: {
      get: (): never => {
        throw new Error("no secrets in tests");
      },
    },
    limits: {},
    correlationId: "test",
    timeoutMs: undefined,
  };
}

function operationContext(signal: AbortSignal): OperationContext {
  return { ...baseContext(signal), operation: "test", deadline: undefined };
}

async function expectCode(promise: Promise<unknown>, code: string): Promise<RakeError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(RakeError);
    const rakeError = error as RakeError;
    expect(rakeError.code).toBe(code);
    return rakeError;
  }
  throw new Error(`Expected rejection with ${code}`);
}

describe("filesystem write and delete", () => {
  let root: string;
  let outside: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "rake-fs-write-"));
    outside = await fs.mkdtemp(path.join(os.tmpdir(), "rake-fs-outside-"));
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(outside, { recursive: true, force: true });
  });

  async function connect(
    config: Record<string, unknown> = {},
  ): Promise<{ instance: ConnectorInstance; controller: AbortController }> {
    const controller = new AbortController();
    const instance = await filesystemConnector.create(
      { root, ...config },
      baseContext(controller.signal),
    );
    await instance.connect(baseContext(controller.signal));
    return { instance, controller };
  }

  function write(
    instance: ConnectorInstance,
    input: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<WriteResult> {
    return instance.execute("write", input, operationContext(signal)) as Promise<WriteResult>;
  }

  it("writes UTF-8 content atomically and reports the result", async () => {
    const { instance, controller } = await connect();
    const result = await write(
      instance,
      { path: "reports/q1.csv", data: "id,amount\n1,10\n", createParents: true },
      controller.signal,
    );

    expect(result).toEqual({
      path: "reports/q1.csv",
      bytesWritten: 15,
      created: true,
      overwritten: false,
    });
    await expect(fs.readFile(path.join(root, "reports", "q1.csv"), "utf8")).resolves.toBe(
      "id,amount\n1,10\n",
    );

    const entries = await fs.readdir(path.join(root, "reports"));
    expect(entries).toEqual(["q1.csv"]);
  });

  it("writes base64 content and tolerates whitespace", async () => {
    const { instance, controller } = await connect();
    const payload = Buffer.from([0, 1, 2, 255, 254]);
    const encoded = `${payload.toString("base64").slice(0, 4)} ${payload.toString("base64").slice(4)}`;

    const result = await write(
      instance,
      { path: "blob.bin", data: encoded, encoding: "base64" },
      controller.signal,
    );

    expect(result.bytesWritten).toBe(payload.byteLength);
    const written = await fs.readFile(path.join(root, "blob.bin"));
    expect(written.equals(payload)).toBe(true);
  });

  it("rejects invalid base64 before touching the filesystem", async () => {
    const { instance, controller } = await connect();
    await expectCode(
      write(
        instance,
        { path: "bad.bin", data: "not base64!", encoding: "base64" },
        controller.signal,
      ),
      "RAKE_INVALID_INPUT",
    );
    await expect(fs.stat(path.join(root, "bad.bin"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("refuses to overwrite by default and honors overwrite: true", async () => {
    const { instance, controller } = await connect();
    await write(instance, { path: "file.txt", data: "first" }, controller.signal);

    const error = await expectCode(
      write(instance, { path: "file.txt", data: "second" }, controller.signal),
      "RAKE_OPERATION_FAILED",
    );
    expect(error.context).toMatchObject({ path: "file.txt", reason: "exists" });

    const replaced = await write(
      instance,
      { path: "file.txt", data: "second", overwrite: true },
      controller.signal,
    );
    expect(replaced).toMatchObject({ created: false, overwritten: true });
    await expect(fs.readFile(path.join(root, "file.txt"), "utf8")).resolves.toBe("second");
  });

  it("supports non-atomic writes", async () => {
    const { instance, controller } = await connect();
    const result = await write(
      instance,
      { path: "plain.txt", data: "plain", atomic: false },
      controller.signal,
    );
    expect(result.bytesWritten).toBe(5);
    await expect(fs.readFile(path.join(root, "plain.txt"), "utf8")).resolves.toBe("plain");
  });

  it("requires the parent directory unless createParents is set", async () => {
    const { instance, controller } = await connect();
    await expectCode(
      write(instance, { path: "missing/child.txt", data: "x" }, controller.signal),
      "RAKE_OPERATION_FAILED",
    );

    await write(
      instance,
      { path: "missing/child.txt", data: "x", createParents: true },
      controller.signal,
    );
    await expect(fs.readFile(path.join(root, "missing", "child.txt"), "utf8")).resolves.toBe("x");
  });

  it("rejects traversal, escaping absolute paths, and writing to the root", async () => {
    const { instance, controller } = await connect();
    await expectCode(
      write(instance, { path: "../escape.txt", data: "x" }, controller.signal),
      "RAKE_PATH_ESCAPE",
    );
    await expectCode(
      write(instance, { path: path.join(outside, "escape.txt"), data: "x" }, controller.signal),
      "RAKE_PATH_ESCAPE",
    );
    await expectCode(
      write(instance, { path: ".", data: "x" }, controller.signal),
      "RAKE_INVALID_INPUT",
    );
  });

  it("enforces maxWriteBytes", async () => {
    const { instance, controller } = await connect({ maxWriteBytes: 4 });
    await expectCode(
      write(instance, { path: "big.txt", data: "12345" }, controller.signal),
      "RAKE_LIMIT_EXCEEDED",
    );
  });

  it("refuses to write through symlinked directories according to policy", async () => {
    await fs.writeFile(path.join(outside, "target.txt"), "outside");
    await fs.symlink(outside, path.join(root, "escape"), "junction");

    const strict = await connect();
    await expectCode(
      write(strict.instance, { path: "escape/new.txt", data: "x" }, strict.controller.signal),
      "RAKE_SYMLINK_REJECTED",
    );

    const permissive = await connect({ followSymlinks: true });
    await expectCode(
      write(
        permissive.instance,
        { path: "escape/new.txt", data: "x" },
        permissive.controller.signal,
      ),
      "RAKE_SYMLINK_REJECTED",
    );
  });

  it("allows a symlinked parent that stays inside the root", async () => {
    await fs.mkdir(path.join(root, "real"));
    await fs.symlink(path.join(root, "real"), path.join(root, "link"), "junction");

    const { instance, controller } = await connect({ followSymlinks: true });
    const result = await write(
      instance,
      { path: "link/file.txt", data: "inside" },
      controller.signal,
    );

    expect(result.path).toBe("link/file.txt");
    await expect(fs.readFile(path.join(root, "real", "file.txt"), "utf8")).resolves.toBe("inside");
  });

  it("reports abort before writing", async () => {
    const { instance, controller } = await connect();
    controller.abort();
    await expectCode(
      write(instance, { path: "aborted.txt", data: "x" }, controller.signal),
      "RAKE_ABORTED",
    );
    await expect(fs.stat(path.join(root, "aborted.txt"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("deletes files, empty directories, and recursive trees", async () => {
    const { instance, controller } = await connect();
    await write(instance, { path: "file.txt", data: "x" }, controller.signal);
    await write(
      instance,
      { path: "tree/one.txt", data: "1", createParents: true },
      controller.signal,
    );
    await write(
      instance,
      { path: "tree/nested/two.txt", data: "2", createParents: true },
      controller.signal,
    );

    await expect(
      instance.execute("delete", { path: "file.txt" }, operationContext(controller.signal)),
    ).resolves.toEqual({ path: "file.txt", deleted: true });

    await expectCode(
      instance.execute("delete", { path: "tree" }, operationContext(controller.signal)),
      "RAKE_OPERATION_FAILED",
    );

    await expect(
      instance.execute(
        "delete",
        { path: "tree", recursive: true },
        operationContext(controller.signal),
      ),
    ).resolves.toEqual({ path: "tree", deleted: true });

    await expect(fs.stat(path.join(root, "tree"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("honors missingOk and refuses to delete the configured root", async () => {
    const { instance, controller } = await connect();
    await expect(
      instance.execute(
        "delete",
        { path: "missing.txt", missingOk: true },
        operationContext(controller.signal),
      ),
    ).resolves.toEqual({ path: "missing.txt", deleted: false });

    await expectCode(
      instance.execute("delete", { path: "." }, operationContext(controller.signal)),
      "RAKE_INVALID_INPUT",
    );
  });

  it("unlinks a symlink without deleting its target", async () => {
    const target = path.join(root, "target.txt");
    await fs.writeFile(target, "keep");
    await fs.symlink(target, path.join(root, "link.txt"), "file").catch(() => undefined);
    const linkPath = path.join(root, "link.txt");
    const created = await fs.lstat(linkPath).then(
      () => true,
      () => false,
    );
    if (!created) {
      return;
    }

    const { instance, controller } = await connect({ followSymlinks: true });
    await instance.execute("delete", { path: "link.txt" }, operationContext(controller.signal));
    await expect(fs.readFile(target, "utf8")).resolves.toBe("keep");
  });

  it("exposes typed write and delete helpers", async () => {
    const { instance, controller } = await connect();
    const invoker = {
      execute: (operation: string, input: unknown, options?: { signal?: AbortSignal }) =>
        instance.execute(operation, input, {
          ...operationContext(controller.signal),
          ...(options?.signal === undefined ? {} : { signal: options.signal }),
        }),
      stream: (operation: string, input: unknown) => {
        const streamFn = instance.stream;
        if (streamFn === undefined) {
          throw new Error("filesystem connector must implement stream");
        }
        return streamFn.call(instance, operation, input, operationContext(controller.signal));
      },
    };

    await writeFile(invoker, { path: "helper.txt", data: "typed" });
    const listing = (await instance.execute(
      "list",
      { path: "." },
      operationContext(controller.signal),
    )) as ListResult;
    expect(listing.entries.map((entry) => entry.path)).toContain("helper.txt");
    await deletePath(invoker, { path: "helper.txt" });
  });
});
