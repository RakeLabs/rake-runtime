import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  type ConnectorContext,
  type ConnectorInstance,
  type OperationContext,
  RakeError,
  runConnectorConformance,
  silentLogger,
} from "@rake/connector-sdk";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type FilesystemConfig,
  filesystemConnector,
  type ListResult,
  listFiles,
} from "../src/index.js";

function baseContext(signal: AbortSignal): ConnectorContext {
  return {
    sourceName: "test",
    signal,
    logger: silentLogger,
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

function readStream(
  instance: ConnectorInstance,
  input: Record<string, unknown>,
  signal: AbortSignal,
): AsyncIterable<unknown> {
  const streamFn = instance.stream;
  if (streamFn === undefined) {
    throw new Error("filesystem connector must implement stream");
  }
  return streamFn.call(instance, "read", input, operationContext(signal));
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

describe("filesystem connector", () => {
  let root: string;
  let outside: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "rake-fs-"));
    outside = await fs.mkdtemp(path.join(os.tmpdir(), "rake-outside-"));
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(outside, { recursive: true, force: true });
  });

  async function writeFile(relative: string, content: string | Uint8Array): Promise<string> {
    const target = path.join(root, relative);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, content);
    return target;
  }

  async function connect(
    config: Partial<FilesystemConfig> = {},
  ): Promise<{ instance: ConnectorInstance; controller: AbortController }> {
    const controller = new AbortController();
    const instance = await filesystemConnector.create(
      { root, ...config },
      baseContext(controller.signal),
    );
    await instance.connect(baseContext(controller.signal));
    return { instance, controller };
  }

  it("passes the connector conformance kit", async () => {
    const report = await runConnectorConformance(filesystemConnector, {
      createConfig: () => ({ root }),
      invalidConfigs: [{}, { root: "" }, { root, unknownKey: true }],
    });
    expect(report.checks.filter((check) => !check.passed)).toEqual([]);
    expect(report.passed).toBe(true);
  });

  it("lists nested entries and hides dotfiles by default", async () => {
    await writeFile("visible.txt", "hello");
    await writeFile(".secret", "hidden");
    await writeFile("nested/deeper/file.txt", "deep");

    const { instance, controller } = await connect();
    const result = (await instance.execute(
      "list",
      { path: ".", recursive: true },
      operationContext(controller.signal),
    )) as ListResult;

    const paths = result.entries.map((entry) => entry.path);
    expect(paths).toContain("visible.txt");
    expect(paths).toContain("nested");
    expect(paths).toContain("nested/deeper");
    expect(paths).toContain("nested/deeper/file.txt");
    expect(paths).not.toContain(".secret");
  });

  it("includes dotfiles when requested", async () => {
    await writeFile("visible.txt", "hello");
    await writeFile(".secret", "hidden");

    const { instance, controller } = await connect();
    const result = (await instance.execute(
      "list",
      { path: ".", includeHidden: true },
      operationContext(controller.signal),
    )) as ListResult;

    expect(result.entries.map((entry) => entry.path).sort()).toEqual([".secret", "visible.txt"]);
  });

  it("rejects path traversal", async () => {
    const { instance, controller } = await connect();
    await expectCode(
      instance.execute("list", { path: "../escape" }, operationContext(controller.signal)),
      "RAKE_PATH_ESCAPE",
    );
  });

  it("reports missing paths", async () => {
    const { instance, controller } = await connect();
    await expectCode(
      instance.execute("list", { path: "missing" }, operationContext(controller.signal)),
      "RAKE_OPERATION_FAILED",
    );
  });

  it("rejects symlinks unless followSymlinks is enabled", async () => {
    const realDir = path.join(root, "real");
    await fs.mkdir(realDir, { recursive: true });
    await fs.writeFile(path.join(realDir, "file.txt"), "content");
    await fs.symlink(realDir, path.join(root, "link"), "junction");

    const strict = await connect();
    await expectCode(
      strict.instance.execute("stat", { path: "link" }, operationContext(strict.controller.signal)),
      "RAKE_SYMLINK_REJECTED",
    );

    const permissive = await connect({ followSymlinks: true });
    const stat = (await permissive.instance.execute(
      "stat",
      { path: "link/file.txt" },
      operationContext(permissive.controller.signal),
    )) as { type: string; size: number };
    expect(stat.type).toBe("file");
    expect(stat.size).toBe(7);
  });

  it("rejects symlinks that resolve outside the root even when following", async () => {
    await fs.writeFile(path.join(outside, "secret.txt"), "outside");
    await fs.symlink(outside, path.join(root, "escape"), "junction");

    const { instance, controller } = await connect({ followSymlinks: true });
    await expectCode(
      instance.execute("stat", { path: "escape/secret.txt" }, operationContext(controller.signal)),
      "RAKE_SYMLINK_REJECTED",
    );
  });

  it("stats a file with metadata", async () => {
    await writeFile("file.txt", "1234567890");
    const { instance, controller } = await connect();
    const stat = (await instance.execute(
      "stat",
      { path: "file.txt" },
      operationContext(controller.signal),
    )) as { type: string; size: number; mode: number; path: string };

    expect(stat.type).toBe("file");
    expect(stat.size).toBe(10);
    expect(stat.path).toBe("file.txt");
    expect(typeof stat.mode).toBe("number");
  });

  it("streams a whole file in bounded chunks", async () => {
    const size = 1024 * 1024 + 123;
    await writeFile("big.bin", Buffer.alloc(size, 7));
    const { instance, controller } = await connect();

    const chunks: number[] = [];
    for await (const chunk of readStream(instance, { path: "big.bin" }, controller.signal)) {
      chunks.push((chunk as Uint8Array).byteLength);
    }

    expect(chunks.length).toBeGreaterThan(1);
    expect(Math.max(...chunks)).toBeLessThanOrEqual(64 * 1024);
    expect(chunks.reduce((total, current) => total + current, 0)).toBe(size);
  });

  it("supports byte ranges", async () => {
    await writeFile("range.txt", "0123456789");
    const { instance, controller } = await connect();
    const chunks: Uint8Array[] = [];
    for await (const chunk of readStream(
      instance,
      { path: "range.txt", start: 2, end: 5 },
      controller.signal,
    )) {
      chunks.push(chunk as Uint8Array);
    }
    expect(Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString()).toBe("2345");
  });

  it("enforces maxReadBytes", async () => {
    await writeFile("file.txt", "0123456789");
    const { instance, controller } = await connect({ maxReadBytes: 4 });
    await expectCode(
      (async () => {
        for await (const _chunk of readStream(instance, { path: "file.txt" }, controller.signal)) {
          // drain
        }
      })(),
      "RAKE_LIMIT_EXCEEDED",
    );
  });

  it("stops a stream when the caller aborts", async () => {
    await writeFile("big.bin", Buffer.alloc(4 * 1024 * 1024, 1));
    const { instance, controller } = await connect();

    const iterator = readStream(instance, { path: "big.bin" }, controller.signal)[
      Symbol.asyncIterator
    ]();

    const first = await iterator.next();
    expect(first.done).toBe(false);
    controller.abort();
    await expectCode(iterator.next(), "RAKE_ABORTED");
  });

  it("enforces maxListEntries", async () => {
    for (let index = 0; index < 5; index += 1) {
      await writeFile(`file-${String(index)}.txt`, "x");
    }
    const { instance, controller } = await connect({ maxListEntries: 2 });
    await expectCode(
      instance.execute("list", { path: "." }, operationContext(controller.signal)),
      "RAKE_LIMIT_EXCEEDED",
    );
  });

  it("fails reads after close", async () => {
    await writeFile("file.txt", "content");
    const { instance, controller } = await connect();
    await instance.close();
    await expectCode(
      (async () => {
        for await (const _chunk of readStream(instance, { path: "file.txt" }, controller.signal)) {
          // drain
        }
      })(),
      "RAKE_CONNECTION_FAILED",
    );
  });

  it("exposes typed helpers that work against any invoker", async () => {
    await writeFile("file.txt", "typed");
    const { instance, controller } = await connect();
    const invoker = {
      execute: (operation: string, input: unknown, options?: { signal?: AbortSignal }) =>
        instance.execute(operation, input, {
          ...operationContext(controller.signal),
          ...(options?.signal === undefined ? {} : { signal: options.signal }),
        }),
      stream: (operation: string, input: unknown, options?: { signal?: AbortSignal }) => {
        const streamFn = instance.stream;
        if (streamFn === undefined) {
          throw new Error("filesystem connector must implement stream");
        }
        return streamFn.call(instance, operation, input, {
          ...operationContext(controller.signal),
          ...(options?.signal === undefined ? {} : { signal: options.signal }),
        });
      },
    };

    const listed = await listFiles(invoker);
    expect(listed.entries.map((entry) => entry.path)).toContain("file.txt");
  });
});
