import { randomUUID } from "node:crypto";
import { createReadStream, type Dirent, type Stats } from "node:fs";
import fs from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import path from "node:path";
import {
  type ConnectorContext,
  type ConnectorInstance,
  defineConnector,
  type HealthStatus,
  isRakeError,
  type OperationContext,
  RakeError,
} from "@rake/connector-sdk";
import { type FilesystemConfig, filesystemConfigValidator } from "./config.js";
import { filesystemManifest } from "./manifest.js";
import {
  type DeleteInputParsed,
  type DeleteResult,
  deleteInputSchema,
  type FileEntry,
  type FileEntryType,
  type FileStat,
  type ListInputParsed,
  type ListResult,
  listInputSchema,
  parseInput,
  type ReadInputParsed,
  readInputSchema,
  type StatInputParsed,
  statInputSchema,
  type WriteInputParsed,
  type WriteResult,
  writeInputSchema,
} from "./operations.js";
import { assertSymlinkPolicy, isWithin, resolveWithinRoot, toRelativePath } from "./paths.js";

const READ_CHUNK_BYTES = 64 * 1024;

function isNotFound(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

async function statOrNull(target: string): Promise<Stats | null> {
  try {
    return await fs.stat(target);
  } catch (error) {
    if (isNotFound(error)) {
      return null;
    }
    throw error;
  }
}

async function lstatOrNull(target: string): Promise<Stats | null> {
  try {
    return await fs.lstat(target);
  } catch (error) {
    if (isNotFound(error)) {
      return null;
    }
    throw error;
  }
}

async function realpathOrNull(target: string): Promise<string | null> {
  try {
    return await fs.realpath(target);
  } catch (error) {
    if (isNotFound(error)) {
      return null;
    }
    throw error;
  }
}

function fileType(stats: Stats): FileEntryType {
  if (stats.isSymbolicLink()) {
    return "symlink";
  }
  if (stats.isFile()) {
    return "file";
  }
  if (stats.isDirectory()) {
    return "directory";
  }
  return "other";
}

function toEntry(root: string, absolutePath: string, stats: Stats): FileEntry {
  return {
    name: path.basename(absolutePath),
    path: toRelativePath(root, absolutePath),
    type: fileType(stats),
    size: stats.size,
    modifiedAt: stats.mtime.toISOString(),
  };
}

function toStat(root: string, absolutePath: string, stats: Stats): FileStat {
  return {
    ...toEntry(root, absolutePath, stats),
    mode: stats.mode,
  };
}

function decodeWriteData(input: WriteInputParsed): Buffer {
  if (input.encoding === "base64") {
    return Buffer.from(input.data.replace(/\s+/gu, ""), "base64");
  }
  return Buffer.from(input.data, "utf8");
}

function isAlreadyExists(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "EEXIST"
  );
}

function mapWriteError(error: unknown, requested: string, overwrite: boolean): RakeError {
  if (isRakeError(error)) {
    return error;
  }
  if (!overwrite && isAlreadyExists(error)) {
    return new RakeError("RAKE_OPERATION_FAILED", `File already exists: ${requested}`, {
      cause: error,
      context: { path: requested, reason: "exists" },
    });
  }
  return new RakeError("RAKE_OPERATION_FAILED", `Failed to write file: ${requested}`, {
    cause: error,
    context: { path: requested },
  });
}

function throwIfAborted(context: OperationContext, requested: string, action: string): void {
  if (context.signal.aborted) {
    throw new RakeError("RAKE_ABORTED", `${action} was aborted`, {
      context: { path: requested },
    });
  }
}

interface WalkOptions {
  readonly recursive: boolean;
  readonly includeHidden: boolean;
}

class FilesystemConnector implements ConnectorInstance {
  readonly manifest = filesystemManifest;
  readonly #config: FilesystemConfig;
  #root: string | undefined;

  constructor(config: FilesystemConfig) {
    this.#config = config;
  }

  async connect(context: ConnectorContext): Promise<void> {
    if (this.#root !== undefined) {
      return;
    }
    let resolved: string;
    try {
      resolved = await fs.realpath(this.#config.root);
    } catch (error) {
      throw new RakeError(
        "RAKE_CONNECTION_FAILED",
        `Filesystem root does not exist: ${this.#config.root}`,
        { cause: error, context: { root: this.#config.root } },
      );
    }
    const stats = await fs.stat(resolved);
    if (!stats.isDirectory()) {
      throw new RakeError(
        "RAKE_CONFIG_INVALID",
        `Filesystem root is not a directory: ${this.#config.root}`,
        { context: { root: this.#config.root } },
      );
    }
    this.#root = resolved;
    context.logger.debug("Filesystem connector connected", { root: resolved });
  }

  async execute(operation: string, input: unknown, context: OperationContext): Promise<unknown> {
    switch (operation) {
      case "list":
        return this.#list(parseInput(listInputSchema, input, operation), context);
      case "stat":
        return this.#stat(parseInput(statInputSchema, input, operation), context);
      case "write":
        return this.#write(parseInput(writeInputSchema, input, operation), context);
      case "delete":
        return this.#delete(parseInput(deleteInputSchema, input, operation), context);
      default:
        throw new RakeError(
          "RAKE_OPERATION_UNSUPPORTED",
          `Filesystem connector does not support operation "${operation}"`,
          { context: { operation } },
        );
    }
  }

  stream(operation: string, input: unknown, context: OperationContext): AsyncIterable<unknown> {
    if (operation !== "read") {
      throw new RakeError(
        "RAKE_OPERATION_UNSUPPORTED",
        `Filesystem connector does not support streaming operation "${operation}"`,
        { context: { operation } },
      );
    }
    const parsed = parseInput(readInputSchema, input, operation);
    return this.#read(parsed, context);
  }

  async healthCheck(_context: ConnectorContext): Promise<HealthStatus> {
    const root = this.#root;
    if (root === undefined) {
      return { status: "unhealthy", message: "Connector is not connected" };
    }
    try {
      const stats = await fs.stat(root);
      if (!stats.isDirectory()) {
        return {
          status: "unhealthy",
          message: "Configured root is no longer a directory",
          details: { root },
        };
      }
      return { status: "healthy", details: { root } };
    } catch (error) {
      return {
        status: "unhealthy",
        message: "Configured root is not accessible",
        details: { root, reason: error instanceof Error ? error.message : String(error) },
      };
    }
  }

  async close(): Promise<void> {
    this.#root = undefined;
  }

  #requireRoot(): string {
    if (this.#root === undefined) {
      throw new RakeError("RAKE_CONNECTION_FAILED", "Filesystem connector is not connected");
    }
    return this.#root;
  }

  async #list(input: ListInputParsed, context: OperationContext): Promise<ListResult> {
    const root = this.#requireRoot();
    const target = resolveWithinRoot(root, input.path);
    await assertSymlinkPolicy(root, target, this.#config.followSymlinks);

    const stats = await statOrNull(target);
    if (stats === null) {
      throw new RakeError("RAKE_OPERATION_FAILED", `Path does not exist: ${input.path}`, {
        context: { path: input.path },
      });
    }

    const includeHidden = input.includeHidden ?? this.#config.includeHidden;
    const entries: FileEntry[] = [];
    if (stats.isDirectory()) {
      await this.#walk(
        root,
        target,
        { recursive: input.recursive, includeHidden },
        entries,
        context,
      );
    } else {
      entries.push(toEntry(root, target, stats));
    }
    return { path: input.path, entries };
  }

  async #walk(
    root: string,
    start: string,
    options: WalkOptions,
    entries: FileEntry[],
    context: OperationContext,
  ): Promise<void> {
    const stack: string[] = [start];
    const visited = new Set<string>();

    while (stack.length > 0) {
      if (context.signal.aborted) {
        throw new RakeError("RAKE_ABORTED", "Listing was aborted", {
          context: { path: toRelativePath(root, start) },
        });
      }
      const current = stack.pop();
      if (current === undefined) {
        break;
      }

      const realCurrent = await realpathOrNull(current);
      if (realCurrent !== null) {
        if (visited.has(realCurrent)) {
          continue;
        }
        visited.add(realCurrent);
      }

      let dirents: Dirent[];
      try {
        dirents = await fs.readdir(current, { withFileTypes: true });
      } catch (error) {
        if (isNotFound(error)) {
          continue;
        }
        throw new RakeError("RAKE_OPERATION_FAILED", "Failed to read directory", {
          cause: error,
          context: { path: toRelativePath(root, current) },
        });
      }

      dirents.sort((left, right) => left.name.localeCompare(right.name));

      for (const dirent of dirents) {
        if (!options.includeHidden && dirent.name.startsWith(".")) {
          continue;
        }
        if (entries.length >= this.#config.maxListEntries) {
          throw new RakeError(
            "RAKE_LIMIT_EXCEEDED",
            `Listing exceeded maxListEntries (${String(this.#config.maxListEntries)})`,
            { context: { limit: this.#config.maxListEntries } },
          );
        }

        const child = path.join(current, dirent.name);
        const childStats = await lstatOrNull(child);
        if (childStats === null) {
          continue;
        }
        entries.push(toEntry(root, child, childStats));

        if (!options.recursive) {
          continue;
        }
        if (childStats.isDirectory()) {
          stack.push(child);
        } else if (childStats.isSymbolicLink() && this.#config.followSymlinks) {
          const realChild = await realpathOrNull(child);
          if (realChild !== null && isWithin(root, realChild)) {
            const realStats = await statOrNull(realChild);
            if (realStats?.isDirectory() === true) {
              stack.push(child);
            }
          }
        }
      }
    }
  }

  async #stat(input: StatInputParsed, _context: OperationContext): Promise<FileStat> {
    const root = this.#requireRoot();
    const target = resolveWithinRoot(root, input.path);
    await assertSymlinkPolicy(root, target, this.#config.followSymlinks);

    const stats = await statOrNull(target);
    if (stats === null) {
      throw new RakeError("RAKE_OPERATION_FAILED", `Path does not exist: ${input.path}`, {
        context: { path: input.path },
      });
    }
    return toStat(root, target, stats);
  }

  async #write(input: WriteInputParsed, context: OperationContext): Promise<WriteResult> {
    const root = this.#requireRoot();
    const requested = resolveWithinRoot(root, input.path);
    if (requested === root) {
      throw new RakeError("RAKE_INVALID_INPUT", "Cannot write to the configured root", {
        context: { path: input.path },
      });
    }

    const data = decodeWriteData(input);
    if (data.byteLength > this.#config.maxWriteBytes) {
      throw new RakeError(
        "RAKE_LIMIT_EXCEEDED",
        `Write exceeds maxWriteBytes (${String(this.#config.maxWriteBytes)})`,
        {
          context: {
            path: input.path,
            requestedBytes: data.byteLength,
            limit: this.#config.maxWriteBytes,
          },
        },
      );
    }
    throwIfAborted(context, input.path, "Write");

    let target = requested;
    const existing = await lstatOrNull(target);
    if (existing?.isSymbolicLink()) {
      if (!this.#config.followSymlinks) {
        throw new RakeError(
          "RAKE_SYMLINK_REJECTED",
          "Symlinks are not followed unless followSymlinks is enabled",
          { context: { requested: input.path } },
        );
      }
      const real = await fs.realpath(target);
      if (!isWithin(root, real)) {
        throw new RakeError(
          "RAKE_SYMLINK_REJECTED",
          "Symlink resolves outside the configured root",
          {
            context: { requested: input.path },
          },
        );
      }
      target = real;
    }
    if (existing?.isDirectory() === true) {
      throw new RakeError("RAKE_OPERATION_FAILED", `Path is a directory: ${input.path}`, {
        context: { path: input.path },
      });
    }
    if (existing !== null && !input.overwrite) {
      throw new RakeError("RAKE_OPERATION_FAILED", `File already exists: ${input.path}`, {
        context: { path: input.path, reason: "exists" },
      });
    }

    const parent = path.dirname(target);
    await this.#ensureWritableParent(root, parent, input.createParents, input.path);

    const result: WriteResult = {
      path: toRelativePath(root, requested),
      bytesWritten: data.byteLength,
      created: existing === null,
      overwritten: existing !== null && input.overwrite,
    };

    throwIfAborted(context, input.path, "Write");

    if (!input.atomic) {
      try {
        await fs.writeFile(target, data, {
          flag: input.overwrite ? "w" : "wx",
          mode: 0o666,
        });
      } catch (error) {
        throw mapWriteError(error, input.path, input.overwrite);
      }
      return result;
    }

    const temp = path.join(parent, `.rake-write-${randomUUID()}.tmp`);
    try {
      await fs.writeFile(temp, data, { flag: "wx", mode: 0o600 });
      if (input.overwrite) {
        await fs.rename(temp, target);
      } else {
        // Reserve the destination atomically before replacing the empty
        // placeholder, so a concurrent writer cannot silently lose data.
        let placeholder: FileHandle | undefined;
        try {
          placeholder = await fs.open(target, "wx", 0o666);
        } catch (error) {
          throw mapWriteError(error, input.path, false);
        } finally {
          if (placeholder !== undefined) {
            await placeholder.close();
          }
        }
        try {
          await fs.rename(temp, target);
        } catch (error) {
          await fs.rm(target, { force: true }).catch(() => undefined);
          throw mapWriteError(error, input.path, false);
        }
      }
    } catch (error) {
      throw mapWriteError(error, input.path, input.overwrite);
    } finally {
      await fs.rm(temp, { force: true }).catch(() => undefined);
    }

    return result;
  }

  async #delete(input: DeleteInputParsed, context: OperationContext): Promise<DeleteResult> {
    const root = this.#requireRoot();
    const target = resolveWithinRoot(root, input.path);
    if (target === root) {
      throw new RakeError("RAKE_INVALID_INPUT", "Cannot delete the configured root", {
        context: { path: input.path },
      });
    }
    await this.#assertContainedAncestors(root, path.dirname(target), input.path);
    throwIfAborted(context, input.path, "Delete");

    const stats = await lstatOrNull(target);
    if (stats === null) {
      if (input.missingOk) {
        return { path: toRelativePath(root, target), deleted: false };
      }
      throw new RakeError("RAKE_OPERATION_FAILED", `Path does not exist: ${input.path}`, {
        context: { path: input.path },
      });
    }

    try {
      if (stats.isDirectory()) {
        if (input.recursive) {
          await fs.rm(target, { recursive: true, force: false });
        } else {
          await fs.rmdir(target);
        }
      } else {
        await fs.unlink(target);
      }
    } catch (error) {
      throw new RakeError("RAKE_OPERATION_FAILED", `Failed to delete path: ${input.path}`, {
        cause: error,
        context: { path: input.path },
      });
    }

    return { path: toRelativePath(root, target), deleted: true };
  }

  /**
   * Walks the existing components of `directory` and enforces the symlink
   * policy, then requires the parent to exist (creating it when allowed) and to
   * resolve inside the root.
   */
  async #ensureWritableParent(
    root: string,
    parent: string,
    createParents: boolean,
    requested: string,
  ): Promise<void> {
    await this.#assertContainedAncestors(root, parent, requested);

    if (createParents) {
      try {
        await fs.mkdir(parent, { recursive: true });
      } catch (error) {
        throw new RakeError(
          "RAKE_OPERATION_FAILED",
          `Failed to create parent directories for: ${requested}`,
          { cause: error, context: { path: requested } },
        );
      }
    }

    const stats = await statOrNull(parent);
    if (stats === null || !stats.isDirectory()) {
      throw new RakeError(
        "RAKE_OPERATION_FAILED",
        `Parent directory does not exist: ${requested}`,
        { context: { path: requested } },
      );
    }

    const realParent = await fs.realpath(parent);
    if (!isWithin(root, realParent)) {
      throw new RakeError(
        "RAKE_SYMLINK_REJECTED",
        "Parent directory resolves outside the configured root",
        { context: { requested } },
      );
    }
  }

  /** Rejects symlinked ancestors that the configured policy forbids. */
  async #assertContainedAncestors(
    root: string,
    directory: string,
    requested: string,
  ): Promise<void> {
    const relative = path.relative(root, directory);
    if (relative === "") {
      return;
    }
    const segments = relative.split(path.sep);
    let current = root;
    for (const segment of segments) {
      current = path.join(current, segment);
      const stats = await lstatOrNull(current);
      if (stats === null) {
        return;
      }
      if (stats.isSymbolicLink()) {
        if (!this.#config.followSymlinks) {
          throw new RakeError(
            "RAKE_SYMLINK_REJECTED",
            "Symlinks are not followed unless followSymlinks is enabled",
            { context: { requested } },
          );
        }
        const real = await fs.realpath(current);
        if (!isWithin(root, real)) {
          throw new RakeError(
            "RAKE_SYMLINK_REJECTED",
            "Symlink resolves outside the configured root",
            { context: { requested } },
          );
        }
      } else if (!stats.isDirectory()) {
        throw new RakeError(
          "RAKE_OPERATION_FAILED",
          `Parent path is not a directory: ${requested}`,
          {
            context: { path: requested },
          },
        );
      }
    }
  }

  async *#read(
    input: ReadInputParsed,
    context: OperationContext,
  ): AsyncGenerator<Uint8Array, void, undefined> {
    const root = this.#requireRoot();
    const target = resolveWithinRoot(root, input.path);
    await assertSymlinkPolicy(root, target, this.#config.followSymlinks);

    const stats = await statOrNull(target);
    if (stats === null) {
      throw new RakeError("RAKE_OPERATION_FAILED", `File does not exist: ${input.path}`, {
        context: { path: input.path },
      });
    }
    if (!stats.isFile()) {
      throw new RakeError("RAKE_OPERATION_FAILED", `Path is not a regular file: ${input.path}`, {
        context: { path: input.path },
      });
    }

    const start = input.start ?? 0;
    const end = input.end;
    if (end !== undefined && end < start) {
      throw new RakeError("RAKE_INVALID_INPUT", "Read range end must be >= start", {
        context: { path: input.path, start, end },
      });
    }
    const requestedBytes = end === undefined ? stats.size - start : end - start + 1;
    if (requestedBytes > this.#config.maxReadBytes) {
      throw new RakeError(
        "RAKE_LIMIT_EXCEEDED",
        `Requested read exceeds maxReadBytes (${String(this.#config.maxReadBytes)})`,
        { context: { requestedBytes, limit: this.#config.maxReadBytes } },
      );
    }

    const stream = createReadStream(target, {
      start,
      ...(end === undefined ? {} : { end }),
      highWaterMark: READ_CHUNK_BYTES,
    });

    const onAbort = (): void => {
      stream.destroy(new Error("read aborted"));
    };
    context.signal.addEventListener("abort", onAbort, { once: true });

    let total = 0;
    try {
      for await (const chunk of stream as AsyncIterable<Buffer>) {
        if (context.signal.aborted) {
          throw new RakeError("RAKE_ABORTED", "Read was aborted", {
            context: { path: input.path },
          });
        }
        total += chunk.byteLength;
        if (total > this.#config.maxReadBytes) {
          throw new RakeError(
            "RAKE_LIMIT_EXCEEDED",
            `Read exceeded maxReadBytes (${String(this.#config.maxReadBytes)})`,
            { context: { limit: this.#config.maxReadBytes } },
          );
        }
        yield new Uint8Array(chunk);
      }
    } catch (error) {
      if (context.signal.aborted) {
        throw new RakeError("RAKE_ABORTED", "Read was aborted", {
          cause: error,
          context: { path: input.path },
        });
      }
      if (isRakeError(error)) {
        throw error;
      }
      throw new RakeError("RAKE_OPERATION_FAILED", `Failed to read file: ${input.path}`, {
        cause: error,
        context: { path: input.path },
      });
    } finally {
      context.signal.removeEventListener("abort", onAbort);
      stream.destroy();
    }
  }
}

/**
 * Local filesystem connector factory.
 *
 * Operations: `list`, `stat`, `read` (streamed), `write`, and `delete`.
 * Writes are root-confined, size-bounded, and atomic by default.
 */
export const filesystemConnector = defineConnector<FilesystemConfig>({
  id: filesystemManifest.id,
  name: filesystemManifest.name,
  version: filesystemManifest.version,
  family: filesystemManifest.family,
  capabilities: filesystemManifest.capabilities,
  operations: filesystemManifest.operations,
  configValidator: filesystemConfigValidator,
  create: (config) => new FilesystemConnector(config),
});
