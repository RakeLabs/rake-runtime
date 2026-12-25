import path from "node:path";
import type {
  SftpAttributes,
  SftpConnectOptions,
  SftpDirectoryEntry,
  SftpReadOptions,
  SftpRenameOptions,
  SftpTransport,
  SftpTransportFactory,
  SftpWriteOptions,
} from "../src/transport.js";

/**
 * An in-memory SFTP transport used by unit and integration tests.
 *
 * It implements the same `SftpTransport` boundary as the ssh2-backed
 * production transport, so the connector logic is exercised without a server,
 * network, or credentials.
 */

const DEFAULT_MTIME_MS = Date.UTC(2026, 0, 2, 3, 4, 5);

type FakeNode =
  | { readonly kind: "file"; readonly content: Buffer; readonly mtimeMs: number }
  | { readonly kind: "directory"; readonly mtimeMs: number }
  | { readonly kind: "symlink"; readonly target: string };

export interface FakeFile {
  readonly path: string;
  readonly content?: string | Buffer;
}

export interface FakeSymlink {
  readonly path: string;
  readonly target: string;
}

function notFound(): Error {
  return Object.assign(new Error("No such file"), { code: 2 });
}

function attributes(node: FakeNode): SftpAttributes {
  return {
    size: node.kind === "file" ? node.content.byteLength : 0,
    mode: node.kind === "file" ? 0o100644 : node.kind === "directory" ? 0o040755 : 0o120777,
    mtimeMs: node.kind === "symlink" ? DEFAULT_MTIME_MS : node.mtimeMs,
    isDirectory: () => node.kind === "directory",
    isFile: () => node.kind === "file",
    isSymbolicLink: () => node.kind === "symlink",
  };
}

class FakeServer {
  readonly #nodes = new Map<string, FakeNode>();
  readonly transports: FakeTransport[] = [];

  addDirectory(directory: string): void {
    let current = "/";
    for (const segment of directory.split("/").filter((part) => part.length > 0)) {
      current = path.posix.join(current, segment);
      const existing = this.#nodes.get(current);
      if (existing === undefined) {
        this.#nodes.set(current, { kind: "directory", mtimeMs: DEFAULT_MTIME_MS });
      } else if (existing.kind !== "directory") {
        throw new Error(`Cannot create directory over ${existing.kind}: ${current}`);
      }
    }
  }

  addFile(file: FakeFile): void {
    const target = path.posix.resolve(file.path);
    this.addDirectory(path.posix.dirname(target));
    this.#nodes.set(target, {
      kind: "file",
      content: Buffer.from(file.content ?? ""),
      mtimeMs: DEFAULT_MTIME_MS,
    });
  }

  addSymlink(link: FakeSymlink): void {
    const target = path.posix.resolve(link.path);
    this.addDirectory(path.posix.dirname(target));
    this.#nodes.set(target, {
      kind: "symlink",
      target: path.posix.resolve(path.posix.dirname(target), link.target),
    });
  }

  /** Resolves symlinked parent components but not the final component. */
  locate(requested: string): string {
    const absolute = path.posix.resolve(requested);
    const parent = path.posix.dirname(absolute);
    const resolvedParent = this.resolve(parent).realPath;
    return path.posix.join(resolvedParent, path.posix.basename(absolute));
  }

  lstat(requested: string): { node: FakeNode; realPath: string } {
    const target = this.locate(requested);
    const node = this.#nodes.get(target);
    if (node === undefined) {
      throw notFound();
    }
    return { node, realPath: target };
  }

  /** Resolves every symlink component and returns the canonical node. */
  resolve(requested: string, depth = 0): { node: FakeNode; realPath: string } {
    if (depth > 40) {
      throw Object.assign(new Error("Too many symbolic links"), { code: 4 });
    }
    const normalized = path.posix.resolve(requested);
    const segments = normalized.split("/").filter((part) => part.length > 0);
    let current = "/";

    for (let index = 0; index < segments.length; index += 1) {
      const candidate = path.posix.join(current, segments[index] ?? "");
      const node = this.#nodes.get(candidate);
      if (node === undefined) {
        throw notFound();
      }
      if (node.kind === "symlink") {
        const rest = segments.slice(index + 1);
        const resolved = rest.length === 0 ? node.target : path.posix.join(node.target, ...rest);
        return this.resolve(resolved, depth + 1);
      }
      current = candidate;
    }

    const node = this.#nodes.get(current);
    if (node === undefined) {
      throw notFound();
    }
    return { node, realPath: current };
  }

  children(directory: string): readonly SftpDirectoryEntry[] {
    const resolved = this.resolve(directory);
    if (resolved.node.kind !== "directory") {
      throw Object.assign(new Error("Not a directory"), { code: 4 });
    }
    const entries: SftpDirectoryEntry[] = [];
    for (const [nodePath, node] of this.#nodes) {
      if (nodePath === resolved.realPath) {
        continue;
      }
      if (path.posix.dirname(nodePath) !== resolved.realPath) {
        continue;
      }
      entries.push({ filename: path.posix.basename(nodePath), attrs: attributes(node) });
    }
    return entries;
  }

  writeFile(requested: string, data: Uint8Array, overwrite: boolean): void {
    const target = this.locate(requested);
    const existing = this.#nodes.get(target);
    if (existing !== undefined && !overwrite) {
      throw Object.assign(new Error("Failure"), { code: 4 });
    }
    if (existing?.kind === "directory") {
      throw Object.assign(new Error("Failure"), { code: 4 });
    }
    this.#nodes.set(target, {
      kind: "file",
      content: Buffer.from(data),
      mtimeMs: Date.now(),
    });
  }

  makeDirectory(requested: string): void {
    const target = this.locate(requested);
    if (this.#nodes.has(target)) {
      throw Object.assign(new Error("Failure"), { code: 4 });
    }
    this.#nodes.set(target, { kind: "directory", mtimeMs: Date.now() });
  }

  removeFile(requested: string): void {
    const target = this.locate(requested);
    const node = this.#nodes.get(target);
    if (node === undefined) {
      throw notFound();
    }
    if (node.kind === "directory") {
      throw Object.assign(new Error("Failure"), { code: 4 });
    }
    this.#nodes.delete(target);
  }

  removeDirectory(requested: string): void {
    const target = this.locate(requested);
    const node = this.#nodes.get(target);
    if (node === undefined) {
      throw notFound();
    }
    if (node.kind !== "directory") {
      throw Object.assign(new Error("Not a directory"), { code: 4 });
    }
    for (const nodePath of this.#nodes.keys()) {
      if (nodePath !== target && path.posix.dirname(nodePath) === target) {
        throw Object.assign(new Error("Directory not empty"), { code: 4 });
      }
    }
    this.#nodes.delete(target);
  }

  rename(oldPath: string, newPath: string, overwrite: boolean): void {
    const from = this.locate(oldPath);
    const to = this.locate(newPath);
    const source = this.#nodes.get(from);
    if (source === undefined) {
      throw notFound();
    }
    const destination = this.#nodes.get(to);
    if (destination !== undefined) {
      if (!overwrite) {
        throw Object.assign(new Error("Failure"), { code: 4 });
      }
      if (destination.kind === "directory") {
        throw Object.assign(new Error("Failure"), { code: 4 });
      }
      this.#nodes.delete(to);
    }

    const moves: { from: string; to: string }[] = [{ from, to }];
    if (source.kind === "directory") {
      for (const nodePath of this.#nodes.keys()) {
        if (nodePath.startsWith(`${from}/`)) {
          moves.push({ from: nodePath, to: `${to}${nodePath.slice(from.length)}` });
        }
      }
    }

    this.addDirectory(path.posix.dirname(to));
    for (const move of moves) {
      const node = this.#nodes.get(move.from);
      if (node !== undefined) {
        this.#nodes.delete(move.from);
        this.#nodes.set(move.to, node);
      }
    }
  }
}

export class FakeTransport implements SftpTransport {
  readonly #server: FakeServer;
  readonly #options: SftpConnectOptions;
  readonly #failConnect: Error | undefined;
  readonly #chunkSize: number;
  readonly #truncateReads: number | undefined;
  connected = false;
  connectCount = 0;
  closeCount = 0;
  readCount = 0;
  writeCount = 0;
  renameCount = 0;

  constructor(
    server: FakeServer,
    options: SftpConnectOptions,
    failConnect: Error | undefined,
    chunkSize: number,
    truncateReads: number | undefined,
  ) {
    this.#server = server;
    this.#options = options;
    this.#failConnect = failConnect;
    this.#chunkSize = chunkSize;
    this.#truncateReads = truncateReads;
  }

  get connectOptions(): SftpConnectOptions {
    return this.#options;
  }

  async connect(): Promise<void> {
    this.connectCount += 1;
    if (this.#failConnect !== undefined) {
      throw this.#failConnect;
    }
    this.connected = true;
  }

  async readdir(remotePath: string): Promise<readonly SftpDirectoryEntry[]> {
    this.#assertConnected();
    return this.#server.children(remotePath);
  }

  async lstat(remotePath: string): Promise<SftpAttributes> {
    this.#assertConnected();
    return attributes(this.#server.lstat(remotePath).node);
  }

  async stat(remotePath: string): Promise<SftpAttributes> {
    this.#assertConnected();
    return attributes(this.#server.resolve(remotePath).node);
  }

  async realpath(remotePath: string): Promise<string> {
    this.#assertConnected();
    return this.#server.resolve(remotePath).realPath;
  }

  createReadStream(remotePath: string, options: SftpReadOptions): AsyncIterable<Uint8Array> {
    this.#assertConnected();
    this.readCount += 1;
    const resolved = this.#server.resolve(remotePath);
    if (resolved.node.kind !== "file") {
      throw Object.assign(new Error("Not a file"), { code: 4 });
    }
    const content = resolved.node.content;
    const start = options.start ?? 0;
    const end = Math.min(options.end ?? content.byteLength - 1, content.byteLength - 1);
    const slice = content.subarray(start, end + 1);
    const chunkSize = this.#chunkSize;
    const limit =
      this.#truncateReads === undefined
        ? slice.byteLength
        : Math.min(slice.byteLength, this.#truncateReads);

    return (async function* (): AsyncGenerator<Uint8Array, void, undefined> {
      for (let offset = 0; offset < limit; offset += chunkSize) {
        if (options.signal.aborted) {
          throw Object.assign(new Error("aborted"), { code: 0 });
        }
        // Yield asynchronously so abort can land between chunks.
        await Promise.resolve();
        yield slice.subarray(offset, Math.min(offset + chunkSize, limit));
      }
    })();
  }

  async writeFile(remotePath: string, data: Uint8Array, options: SftpWriteOptions): Promise<void> {
    this.#assertConnected();
    this.writeCount += 1;
    if (options.signal.aborted) {
      throw Object.assign(new Error("aborted"), { code: 0 });
    }
    await Promise.resolve();
    this.#server.writeFile(remotePath, data, options.overwrite);
  }

  async mkdir(remotePath: string): Promise<void> {
    this.#assertConnected();
    this.#server.makeDirectory(remotePath);
  }

  async unlink(remotePath: string): Promise<void> {
    this.#assertConnected();
    this.#server.removeFile(remotePath);
  }

  async rmdir(remotePath: string): Promise<void> {
    this.#assertConnected();
    this.#server.removeDirectory(remotePath);
  }

  async rename(oldPath: string, newPath: string, options: SftpRenameOptions): Promise<void> {
    this.#assertConnected();
    this.renameCount += 1;
    if (options.signal.aborted) {
      throw Object.assign(new Error("aborted"), { code: 0 });
    }
    this.#server.rename(oldPath, newPath, options.overwrite);
  }

  async close(): Promise<void> {
    this.closeCount += 1;
    this.connected = false;
  }
  #assertConnected(): void {
    if (!this.connected) {
      throw Object.assign(new Error("SFTP session is not connected"), { code: 0 });
    }
  }
}

export interface FakeServerHandle {
  readonly factory: SftpTransportFactory;
  readonly server: FakeServer;
  readonly transports: readonly FakeTransport[];
  readonly connectOptions: readonly SftpConnectOptions[];
}

export interface FakeServerOptions {
  readonly files?: readonly FakeFile[];
  readonly symlinks?: readonly FakeSymlink[];
  readonly directories?: readonly string[];
  readonly failConnect?: Error;
  readonly chunkSize?: number;
  /** Yields at most this many bytes per read while metadata still reports full size. */
  readonly truncateReads?: number;
}

/** Builds a fake SFTP server and a transport factory that serves it. */
export function createFakeServer(options: FakeServerOptions = {}): FakeServerHandle {
  const server = new FakeServer();
  for (const directory of options.directories ?? []) {
    server.addDirectory(directory);
  }
  for (const file of options.files ?? []) {
    server.addFile(file);
  }
  for (const symlink of options.symlinks ?? []) {
    server.addSymlink(symlink);
  }

  const chunkSize = options.chunkSize ?? 4;
  const factory: SftpTransportFactory = (connectOptions) => {
    const transport = new FakeTransport(
      server,
      connectOptions,
      options.failConnect,
      chunkSize,
      options.truncateReads,
    );
    server.transports.push(transport);
    return transport;
  };

  return {
    factory,
    server,
    get transports(): readonly FakeTransport[] {
      return server.transports;
    },
    get connectOptions(): readonly SftpConnectOptions[] {
      return server.transports.map((transport) => transport.connectOptions);
    },
  };
}
