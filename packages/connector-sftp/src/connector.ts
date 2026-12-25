import { randomUUID } from "node:crypto";
import { open } from "node:fs/promises";
import path from "node:path";
import {
  type ConnectorContext,
  type ConnectorFactory,
  type ConnectorInstance,
  defineConnector,
  type HealthStatus,
  isRakeError,
  type OperationContext,
  RakeError,
} from "@rake/connector-sdk";
import { type SftpConfig, sftpConfigValidator } from "./config.js";
import { createHostKeyVerifier } from "./hostkey.js";
import { sftpManifest } from "./manifest.js";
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
import { isWithinRemoteRoot, resolveRemotePath, toRemoteRelativePath } from "./paths.js";
import {
  type SftpAttributes,
  type SftpTransport,
  type SftpTransportFactory,
  ssh2TransportFactory,
} from "./transport.js";

const READ_CHUNK_BYTES = 64 * 1024;
const MAX_KNOWN_HOSTS_BYTES = 1024 * 1024;

/** SFTP status code 2 (`NO_SUCH_FILE`) and message fallbacks. */
function isNotFound(error: unknown): boolean {
  if (typeof error !== "object" || error === null) {
    return false;
  }
  if ("code" in error && (error as { code?: unknown }).code === 2) {
    return true;
  }
  const message = (error as { message?: unknown }).message;
  return typeof message === "string" && /no such file|not found/i.test(message);
}

function fileType(attributes: SftpAttributes): FileEntryType {
  if (attributes.isSymbolicLink()) {
    return "symlink";
  }
  if (attributes.isFile()) {
    return "file";
  }
  if (attributes.isDirectory()) {
    return "directory";
  }
  return "other";
}

function toEntry(root: string, absolutePath: string, attributes: SftpAttributes): FileEntry {
  return {
    name: path.posix.basename(absolutePath),
    path: toRemoteRelativePath(root, absolutePath),
    type: fileType(attributes),
    size: attributes.size,
    modifiedAt: new Date(attributes.mtimeMs).toISOString(),
  };
}

function toStat(root: string, absolutePath: string, attributes: SftpAttributes): FileStat {
  return {
    ...toEntry(root, absolutePath, attributes),
    mode: attributes.mode,
  };
}

function decodeWriteData(input: WriteInputParsed): Buffer {
  if (input.encoding === "base64") {
    return Buffer.from(input.data.replace(/\s+/gu, ""), "base64");
  }
  return Buffer.from(input.data, "utf8");
}

function throwIfAborted(context: OperationContext, requested: string, action: string): void {
  if (context.signal.aborted) {
    throw new RakeError("RAKE_ABORTED", `${action} was aborted`, {
      context: { path: requested },
    });
  }
}

function wrapError(
  error: unknown,
  code: "RAKE_CONNECTION_FAILED" | "RAKE_OPERATION_FAILED",
  message: string,
  context: Record<string, unknown>,
): RakeError {
  if (isRakeError(error)) {
    return error;
  }
  return new RakeError(code, message, { cause: error, context });
}

async function resolveSecret(
  context: ConnectorContext,
  reference: string | undefined,
): Promise<string | undefined> {
  if (reference === undefined) {
    return undefined;
  }
  let value: string;
  try {
    value = await context.secrets.get(reference);
  } catch (error) {
    throw new RakeError("RAKE_CONNECTION_FAILED", "Failed to resolve SFTP credential", {
      cause: error,
      context: { reference },
    });
  }
  if (value.length === 0) {
    throw new RakeError("RAKE_CONNECTION_FAILED", "SFTP credential resolved to an empty value", {
      context: { reference },
    });
  }
  return value;
}

interface Credentials {
  readonly password?: string | undefined;
  readonly privateKey?: string | undefined;
  readonly passphrase?: string | undefined;
}

async function resolveCredentials(
  config: SftpConfig,
  context: ConnectorContext,
): Promise<Credentials> {
  const password =
    config.passwordSecret === undefined
      ? config.password
      : await resolveSecret(context, config.passwordSecret);
  const privateKey =
    config.privateKeySecret === undefined
      ? config.privateKey
      : await resolveSecret(context, config.privateKeySecret);
  const passphrase =
    config.passphraseSecret === undefined
      ? config.passphrase
      : await resolveSecret(context, config.passphraseSecret);
  return { password, privateKey, passphrase };
}

/**
 * Loads inline `known_hosts` lines and, when configured, a bounded local file.
 * The file is read at connect time so configuration parsing stays synchronous
 * and unreadable files fail closed before a transport is created.
 */
async function loadKnownHosts(config: SftpConfig): Promise<readonly string[]> {
  const inline = config.knownHosts ?? [];
  if (config.knownHostsFile === undefined) {
    return inline;
  }

  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(config.knownHostsFile, "r");
    const stats = await handle.stat();
    if (!stats.isFile()) {
      throw new RakeError("RAKE_CONFIG_INVALID", "SFTP known_hosts path is not a regular file", {
        context: { path: config.knownHostsFile },
      });
    }
    if (stats.size > MAX_KNOWN_HOSTS_BYTES) {
      throw new RakeError(
        "RAKE_CONFIG_INVALID",
        `SFTP known_hosts file exceeds the ${String(MAX_KNOWN_HOSTS_BYTES)} byte limit`,
        { context: { path: config.knownHostsFile, limit: MAX_KNOWN_HOSTS_BYTES } },
      );
    }
    const text = await handle.readFile({ encoding: "utf8" });
    return [...inline, ...text.split(/\r?\n/)];
  } catch (error) {
    if (isRakeError(error)) {
      throw error;
    }
    throw new RakeError("RAKE_CONNECTION_FAILED", "Failed to read SFTP known_hosts file", {
      cause: error,
      context: { path: config.knownHostsFile },
    });
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

class SftpConnector implements ConnectorInstance {
  readonly manifest = sftpManifest;
  readonly #config: SftpConfig;
  readonly #transportFactory: SftpTransportFactory;
  #transport: SftpTransport | undefined;
  #root: string | undefined;

  constructor(config: SftpConfig, transportFactory: SftpTransportFactory) {
    this.#config = config;
    this.#transportFactory = transportFactory;
  }

  async connect(context: ConnectorContext): Promise<void> {
    if (this.#transport !== undefined) {
      return;
    }
    const credentials = await resolveCredentials(this.#config, context);
    const knownHosts = await loadKnownHosts(this.#config);
    const transport = this.#transportFactory({
      host: this.#config.host,
      port: this.#config.port,
      username: this.#config.username,
      readyTimeoutMs: this.#config.readyTimeoutMs,
      hostVerifier: createHostKeyVerifier({ ...this.#config, knownHosts }),
      ...credentials,
    });

    try {
      await transport.connect();
      const realRoot = await transport.realpath(this.#config.root);
      if (!path.posix.isAbsolute(realRoot)) {
        throw new RakeError(
          "RAKE_CONNECTION_FAILED",
          "Server returned a non-absolute real path for the configured root",
          { context: { root: this.#config.root } },
        );
      }
      const stats = await transport.stat(realRoot);
      if (!stats.isDirectory()) {
        throw new RakeError(
          "RAKE_CONFIG_INVALID",
          `SFTP root is not a directory: ${this.#config.root}`,
          { context: { root: this.#config.root } },
        );
      }
      this.#root = realRoot;
      this.#transport = transport;
      context.logger.debug("SFTP connector connected", {
        host: this.#config.host,
        port: this.#config.port,
        root: realRoot,
      });
    } catch (error) {
      await transport.close().catch(() => undefined);
      throw wrapError(error, "RAKE_CONNECTION_FAILED", "Failed to connect to the SFTP server", {
        host: this.#config.host,
        port: this.#config.port,
      });
    }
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
          `SFTP connector does not support operation "${operation}"`,
          { context: { operation } },
        );
    }
  }

  stream(operation: string, input: unknown, context: OperationContext): AsyncIterable<unknown> {
    if (operation !== "read") {
      throw new RakeError(
        "RAKE_OPERATION_UNSUPPORTED",
        `SFTP connector does not support streaming operation "${operation}"`,
        { context: { operation } },
      );
    }
    const parsed = parseInput(readInputSchema, input, operation);
    return this.#read(parsed, context);
  }

  async healthCheck(_context: ConnectorContext): Promise<HealthStatus> {
    const transport = this.#transport;
    const root = this.#root;
    if (transport === undefined || root === undefined) {
      return { status: "unhealthy", message: "Connector is not connected" };
    }
    try {
      const stats = await transport.stat(root);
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
    const transport = this.#transport;
    this.#transport = undefined;
    this.#root = undefined;
    if (transport === undefined) {
      return;
    }
    await transport.close().catch(() => undefined);
  }

  #requireSession(): { transport: SftpTransport; root: string } {
    const transport = this.#transport;
    const root = this.#root;
    if (transport === undefined || root === undefined) {
      throw new RakeError("RAKE_CONNECTION_FAILED", "SFTP connector is not connected");
    }
    return { transport, root };
  }

  async #assertSymlinkPolicy(
    transport: SftpTransport,
    root: string,
    target: string,
    followSymlinks: boolean,
  ): Promise<void> {
    if (followSymlinks) {
      let real: string;
      try {
        real = await transport.realpath(target);
      } catch {
        return;
      }
      if (!isWithinRemoteRoot(root, real)) {
        throw new RakeError(
          "RAKE_SYMLINK_REJECTED",
          "Symlink resolves outside the configured root",
          {
            context: { requested: toRemoteRelativePath(root, target) },
          },
        );
      }
      return;
    }

    const relative = path.posix.relative(root, target);
    const segments = relative === "" ? [] : relative.split("/");
    let current = root;
    for (const segment of segments) {
      current = path.posix.join(current, segment);
      let attributes: SftpAttributes;
      try {
        attributes = await transport.lstat(current);
      } catch {
        return;
      }
      if (attributes.isSymbolicLink()) {
        throw new RakeError(
          "RAKE_SYMLINK_REJECTED",
          "Symlinks are not followed unless followSymlinks is enabled",
          { context: { requested: toRemoteRelativePath(root, target) } },
        );
      }
    }
  }

  async #list(input: ListInputParsed, context: OperationContext): Promise<ListResult> {
    const { transport, root } = this.#requireSession();
    const target = resolveRemotePath(root, input.path);
    await this.#assertSymlinkPolicy(transport, root, target, this.#config.followSymlinks);

    let attributes: SftpAttributes;
    try {
      attributes = await transport.stat(target);
    } catch (error) {
      if (isNotFound(error)) {
        throw new RakeError("RAKE_OPERATION_FAILED", `Path does not exist: ${input.path}`, {
          context: { path: input.path },
        });
      }
      throw wrapError(error, "RAKE_OPERATION_FAILED", "Failed to stat path", { path: input.path });
    }

    const includeHidden = input.includeHidden ?? this.#config.includeHidden;
    const entries: FileEntry[] = [];
    if (attributes.isDirectory()) {
      await this.#walk(
        transport,
        root,
        target,
        { recursive: input.recursive, includeHidden },
        entries,
        context,
      );
    } else {
      entries.push(toEntry(root, target, attributes));
    }
    return { path: input.path, entries };
  }

  async #walk(
    transport: SftpTransport,
    root: string,
    start: string,
    options: { readonly recursive: boolean; readonly includeHidden: boolean },
    entries: FileEntry[],
    context: OperationContext,
  ): Promise<void> {
    const stack: string[] = [start];
    const visited = new Set<string>();

    while (stack.length > 0) {
      if (context.signal.aborted) {
        throw new RakeError("RAKE_ABORTED", "Listing was aborted", {
          context: { path: toRemoteRelativePath(root, start) },
        });
      }
      const current = stack.pop();
      if (current === undefined) {
        break;
      }

      try {
        const realCurrent = await transport.realpath(current);
        if (visited.has(realCurrent)) {
          continue;
        }
        visited.add(realCurrent);
      } catch {
        // A missing or unresolvable directory is skipped rather than failing
        // the whole listing; the parent readdir already reported entries.
      }

      let dirents: readonly { readonly filename: string; readonly attrs: SftpAttributes }[];
      try {
        dirents = await transport.readdir(current);
      } catch (error) {
        if (isNotFound(error)) {
          continue;
        }
        throw wrapError(error, "RAKE_OPERATION_FAILED", "Failed to read directory", {
          path: toRemoteRelativePath(root, current),
        });
      }

      const sorted = [...dirents].sort((left, right) =>
        left.filename.localeCompare(right.filename),
      );

      for (const dirent of sorted) {
        if (!options.includeHidden && dirent.filename.startsWith(".")) {
          continue;
        }
        if (entries.length >= this.#config.maxListEntries) {
          throw new RakeError(
            "RAKE_LIMIT_EXCEEDED",
            `Listing exceeded maxListEntries (${String(this.#config.maxListEntries)})`,
            { context: { limit: this.#config.maxListEntries } },
          );
        }

        const child = path.posix.join(current, dirent.filename);
        entries.push(toEntry(root, child, dirent.attrs));

        if (!options.recursive) {
          continue;
        }
        if (dirent.attrs.isDirectory()) {
          stack.push(child);
        } else if (dirent.attrs.isSymbolicLink() && this.#config.followSymlinks) {
          try {
            const realChild = await transport.realpath(child);
            if (!isWithinRemoteRoot(root, realChild)) {
              continue;
            }
            const realStats = await transport.stat(realChild);
            if (realStats.isDirectory()) {
              stack.push(child);
            }
          } catch {
            // An unresolvable symlink is listed but not descended into.
          }
        }
      }
    }
  }

  async #stat(input: StatInputParsed, _context: OperationContext): Promise<FileStat> {
    const { transport, root } = this.#requireSession();
    const target = resolveRemotePath(root, input.path);
    await this.#assertSymlinkPolicy(transport, root, target, this.#config.followSymlinks);

    try {
      const attributes = await transport.stat(target);
      return toStat(root, target, attributes);
    } catch (error) {
      if (isNotFound(error)) {
        throw new RakeError("RAKE_OPERATION_FAILED", `Path does not exist: ${input.path}`, {
          context: { path: input.path },
        });
      }
      throw wrapError(error, "RAKE_OPERATION_FAILED", "Failed to stat path", { path: input.path });
    }
  }

  async #write(input: WriteInputParsed, context: OperationContext): Promise<WriteResult> {
    const { transport, root } = this.#requireSession();
    const requested = resolveRemotePath(root, input.path);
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
    let attributes: SftpAttributes | undefined;
    try {
      attributes = await transport.lstat(requested);
    } catch (error) {
      if (!isNotFound(error)) {
        throw wrapError(error, "RAKE_OPERATION_FAILED", "Failed to inspect write destination", {
          path: input.path,
        });
      }
    }

    if (attributes?.isSymbolicLink() === true) {
      if (!this.#config.followSymlinks) {
        throw new RakeError(
          "RAKE_SYMLINK_REJECTED",
          "Symlinks are not followed unless followSymlinks is enabled",
          { context: { requested: input.path } },
        );
      }
      let real: string;
      try {
        real = await transport.realpath(requested);
      } catch (error) {
        throw new RakeError(
          "RAKE_OPERATION_FAILED",
          `Symlink target cannot be resolved: ${input.path}`,
          { cause: error, context: { path: input.path } },
        );
      }
      if (!isWithinRemoteRoot(root, real)) {
        throw new RakeError(
          "RAKE_SYMLINK_REJECTED",
          "Symlink resolves outside the configured root",
          { context: { requested: input.path } },
        );
      }
      target = real;
      try {
        attributes = await transport.stat(target);
      } catch (error) {
        throw wrapError(error, "RAKE_OPERATION_FAILED", "Failed to inspect write destination", {
          path: input.path,
        });
      }
    }

    if (attributes?.isDirectory() === true) {
      throw new RakeError("RAKE_OPERATION_FAILED", `Path is a directory: ${input.path}`, {
        context: { path: input.path },
      });
    }
    if (attributes !== undefined && !input.overwrite) {
      throw new RakeError("RAKE_OPERATION_FAILED", `File already exists: ${input.path}`, {
        context: { path: input.path, reason: "exists" },
      });
    }

    const parent = path.posix.dirname(target);
    const realParent = await this.#ensureWritableParent(
      transport,
      root,
      parent,
      input.createParents,
      input.path,
    );
    target = path.posix.join(realParent, path.posix.basename(target));

    const result: WriteResult = {
      path: toRemoteRelativePath(root, requested),
      bytesWritten: data.byteLength,
      created: attributes === undefined,
      overwritten: attributes !== undefined && input.overwrite,
    };

    throwIfAborted(context, input.path, "Write");

    if (!input.atomic) {
      try {
        await transport.writeFile(target, data, {
          overwrite: input.overwrite,
          highWaterMark: READ_CHUNK_BYTES,
          signal: context.signal,
        });
      } catch (error) {
        throw wrapError(error, "RAKE_OPERATION_FAILED", `Failed to write file: ${input.path}`, {
          path: input.path,
        });
      }
      return result;
    }

    const temp = path.posix.join(realParent, `.rake-write-${randomUUID()}.tmp`);
    try {
      await transport.writeFile(temp, data, {
        overwrite: false,
        highWaterMark: READ_CHUNK_BYTES,
        signal: context.signal,
      });
      if (input.overwrite) {
        await transport.rename(temp, target, {
          overwrite: true,
          signal: context.signal,
        });
      } else {
        // Reserve the destination exclusively before replacing the empty
        // placeholder, so a concurrent writer cannot silently lose data.
        await transport.writeFile(target, new Uint8Array(0), {
          overwrite: false,
          highWaterMark: READ_CHUNK_BYTES,
          signal: context.signal,
        });
        try {
          await transport.rename(temp, target, {
            overwrite: true,
            signal: context.signal,
          });
        } catch (error) {
          await transport.unlink(target).catch(() => undefined);
          throw error;
        }
      }
    } catch (error) {
      throw wrapError(error, "RAKE_OPERATION_FAILED", `Failed to write file: ${input.path}`, {
        path: input.path,
      });
    } finally {
      await transport.unlink(temp).catch(() => undefined);
    }

    return result;
  }

  async #delete(input: DeleteInputParsed, context: OperationContext): Promise<DeleteResult> {
    const { transport, root } = this.#requireSession();
    const target = resolveRemotePath(root, input.path);
    if (target === root) {
      throw new RakeError("RAKE_INVALID_INPUT", "Cannot delete the configured root", {
        context: { path: input.path },
      });
    }
    await this.#assertContainedAncestors(transport, root, path.posix.dirname(target), input.path);
    throwIfAborted(context, input.path, "Delete");

    let attributes: SftpAttributes;
    try {
      attributes = await transport.lstat(target);
    } catch (error) {
      if (isNotFound(error)) {
        if (input.missingOk) {
          return { path: toRemoteRelativePath(root, target), deleted: false };
        }
        throw new RakeError("RAKE_OPERATION_FAILED", `Path does not exist: ${input.path}`, {
          context: { path: input.path },
        });
      }
      throw wrapError(error, "RAKE_OPERATION_FAILED", "Failed to inspect delete target", {
        path: input.path,
      });
    }

    try {
      if (attributes.isDirectory()) {
        if (input.recursive) {
          await this.#deleteTree(transport, target, context);
        } else {
          await transport.rmdir(target);
        }
      } else {
        await transport.unlink(target);
      }
    } catch (error) {
      throw wrapError(error, "RAKE_OPERATION_FAILED", `Failed to delete path: ${input.path}`, {
        path: input.path,
      });
    }

    return { path: toRemoteRelativePath(root, target), deleted: true };
  }

  async #deleteTree(
    transport: SftpTransport,
    target: string,
    context: OperationContext,
  ): Promise<void> {
    let removed = 0;
    const stack: { readonly path: string; readonly expanded: boolean }[] = [
      { path: target, expanded: false },
    ];

    while (stack.length > 0) {
      if (context.signal.aborted) {
        throw new RakeError("RAKE_ABORTED", "Delete was aborted", {
          context: { path: target },
        });
      }
      const item = stack.pop();
      if (item === undefined) {
        break;
      }

      if (item.expanded) {
        await transport.rmdir(item.path);
        removed += 1;
      } else {
        const attributes = await transport.lstat(item.path);
        if (attributes.isDirectory()) {
          stack.push({ path: item.path, expanded: true });
          const entries = await transport.readdir(item.path);
          for (const entry of entries) {
            stack.push({
              path: path.posix.join(item.path, entry.filename),
              expanded: false,
            });
          }
        } else {
          await transport.unlink(item.path);
          removed += 1;
        }
      }

      if (removed > this.#config.maxDeleteEntries) {
        throw new RakeError(
          "RAKE_LIMIT_EXCEEDED",
          `Recursive delete exceeded maxDeleteEntries (${String(this.#config.maxDeleteEntries)})`,
          { context: { limit: this.#config.maxDeleteEntries } },
        );
      }
    }
  }

  async #ensureWritableParent(
    transport: SftpTransport,
    root: string,
    parent: string,
    createParents: boolean,
    requested: string,
  ): Promise<string> {
    await this.#assertContainedAncestors(transport, root, parent, requested);

    if (createParents) {
      await this.#createRemoteDirectories(transport, root, parent, requested);
    }

    let attributes: SftpAttributes;
    try {
      attributes = await transport.stat(parent);
    } catch (error) {
      throw new RakeError(
        "RAKE_OPERATION_FAILED",
        `Parent directory does not exist: ${requested}`,
        { cause: error, context: { path: requested } },
      );
    }
    if (!attributes.isDirectory()) {
      throw new RakeError("RAKE_OPERATION_FAILED", `Parent path is not a directory: ${requested}`, {
        context: { path: requested },
      });
    }

    const realParent = await transport.realpath(parent);
    if (!isWithinRemoteRoot(root, realParent)) {
      throw new RakeError(
        "RAKE_SYMLINK_REJECTED",
        "Parent directory resolves outside the configured root",
        { context: { requested } },
      );
    }
    return realParent;
  }

  async #createRemoteDirectories(
    transport: SftpTransport,
    root: string,
    parent: string,
    requested: string,
  ): Promise<void> {
    const relative = path.posix.relative(root, parent);
    if (relative === "" || relative === ".") {
      return;
    }

    let current = root;
    for (const segment of relative.split("/")) {
      current = path.posix.join(current, segment);
      try {
        const attributes = await transport.lstat(current);
        const directory =
          attributes.isDirectory() ||
          (attributes.isSymbolicLink() &&
            this.#config.followSymlinks &&
            (await transport.stat(current)).isDirectory());
        if (!directory) {
          throw new RakeError(
            "RAKE_OPERATION_FAILED",
            `Parent path is not a directory: ${requested}`,
            { context: { path: requested } },
          );
        }
        continue;
      } catch (error) {
        if (isRakeError(error)) {
          throw error;
        }
        if (!isNotFound(error)) {
          throw wrapError(error, "RAKE_OPERATION_FAILED", "Failed to inspect parent directory", {
            path: requested,
          });
        }
      }

      try {
        await transport.mkdir(current);
      } catch (error) {
        // A concurrent creator may have won; accept only when it is now a
        // directory, otherwise the original failure is the useful one.
        const attributes = await transport.stat(current).catch(() => undefined);
        if (attributes?.isDirectory() !== true) {
          throw wrapError(
            error,
            "RAKE_OPERATION_FAILED",
            `Failed to create parent directory: ${requested}`,
            { path: requested },
          );
        }
      }
    }
  }

  /** Rejects symlinked ancestors that the configured policy forbids. */
  async #assertContainedAncestors(
    transport: SftpTransport,
    root: string,
    directory: string,
    requested: string,
  ): Promise<void> {
    const relative = path.posix.relative(root, directory);
    if (relative === "" || relative === ".") {
      return;
    }

    let current = root;
    for (const segment of relative.split("/")) {
      current = path.posix.join(current, segment);
      let attributes: SftpAttributes;
      try {
        attributes = await transport.lstat(current);
      } catch (error) {
        if (isNotFound(error)) {
          return;
        }
        throw wrapError(error, "RAKE_OPERATION_FAILED", "Failed to inspect parent directory", {
          path: requested,
        });
      }

      if (attributes.isSymbolicLink()) {
        if (!this.#config.followSymlinks) {
          throw new RakeError(
            "RAKE_SYMLINK_REJECTED",
            "Symlinks are not followed unless followSymlinks is enabled",
            { context: { requested } },
          );
        }
        const real = await transport.realpath(current);
        if (!isWithinRemoteRoot(root, real)) {
          throw new RakeError(
            "RAKE_SYMLINK_REJECTED",
            "Symlink resolves outside the configured root",
            { context: { requested } },
          );
        }
      } else if (!attributes.isDirectory()) {
        throw new RakeError(
          "RAKE_OPERATION_FAILED",
          `Parent path is not a directory: ${requested}`,
          { context: { path: requested } },
        );
      }
    }
  }

  async *#read(
    input: ReadInputParsed,
    context: OperationContext,
  ): AsyncGenerator<Uint8Array, void, undefined> {
    const { transport, root } = this.#requireSession();
    const target = resolveRemotePath(root, input.path);
    await this.#assertSymlinkPolicy(transport, root, target, this.#config.followSymlinks);

    let attributes: SftpAttributes;
    try {
      attributes = await transport.stat(target);
    } catch (error) {
      if (isNotFound(error)) {
        throw new RakeError("RAKE_OPERATION_FAILED", `File does not exist: ${input.path}`, {
          context: { path: input.path },
        });
      }
      throw wrapError(error, "RAKE_OPERATION_FAILED", "Failed to stat file", { path: input.path });
    }
    if (!attributes.isFile()) {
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

    const lastByte = attributes.size === 0 ? -1 : attributes.size - 1;
    const requestedEnd = end ?? lastByte;
    const clampedEnd = Math.min(requestedEnd, lastByte);
    const requestedBytes = Math.max(0, clampedEnd - start + 1);
    if (requestedBytes > this.#config.maxReadBytes) {
      throw new RakeError(
        "RAKE_LIMIT_EXCEEDED",
        `Requested read exceeds maxReadBytes (${String(this.#config.maxReadBytes)})`,
        { context: { requestedBytes, limit: this.#config.maxReadBytes } },
      );
    }
    if (requestedBytes === 0) {
      return;
    }

    const stream = transport.createReadStream(target, {
      start,
      end: clampedEnd,
      highWaterMark: READ_CHUNK_BYTES,
      signal: context.signal,
    });

    let total = 0;
    try {
      for await (const chunk of stream) {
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
        yield chunk;
      }
      if (total !== requestedBytes) {
        throw new RakeError(
          "RAKE_OPERATION_FAILED",
          `Read ended before the requested range was transferred: ${input.path}`,
          {
            context: {
              path: input.path,
              expectedBytes: requestedBytes,
              receivedBytes: total,
            },
          },
        );
      }
    } catch (error) {
      if (context.signal.aborted) {
        throw new RakeError("RAKE_ABORTED", "Read was aborted", {
          cause: error,
          context: { path: input.path },
        });
      }
      throw wrapError(error, "RAKE_OPERATION_FAILED", `Failed to read file: ${input.path}`, {
        path: input.path,
      });
    }
  }
}

/**
 * Creates an SFTP connector factory with an injectable transport. Tests use
 * this to exercise the connector without a real server; production code uses
 * the default `sftpConnector`.
 */
export function createSftpConnector(
  transportFactory: SftpTransportFactory = ssh2TransportFactory,
): ConnectorFactory {
  return defineConnector<SftpConfig>({
    id: sftpManifest.id,
    name: sftpManifest.name,
    version: sftpManifest.version,
    family: sftpManifest.family,
    capabilities: sftpManifest.capabilities,
    operations: sftpManifest.operations,
    configValidator: sftpConfigValidator,
    create: (config) => new SftpConnector(config, transportFactory),
  });
}

/**
 * SFTP connector factory.
 *
 * Operations: `list`, `stat`, `read` (streamed), `write`, and `delete`.
 * Host keys are always verified; writes are root-confined, size-bounded, and
 * atomic by default.
 */
export const sftpConnector: ConnectorFactory = createSftpConnector();
