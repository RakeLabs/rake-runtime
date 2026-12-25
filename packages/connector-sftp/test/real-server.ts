import { Buffer } from "node:buffer";
import { Server, utils } from "ssh2";
import type { Attributes, Connection, FileEntry, SFTPWrapper } from "ssh2";

/**
 * A loopback, in-memory SFTP server built on ssh2's supported server API.
 *
 * It exists so the production `ssh2TransportFactory` can be exercised over a
 * real SSH/SFTP handshake without an external service. It is intentionally
 * small: fixed synthetic fixtures, password auth only, in-memory writes with a
 * byte cap, and no symlink or extended-request support. Every request without a
 * handler is rejected by ssh2 with `OP_UNSUPPORTED`, which also exercises the
 * transport's fallback when `posix-rename@openssh.com` is unavailable.
 */

export const TEST_SFTP_USERNAME = "deploy";
export const TEST_SFTP_PASSWORD = "sftp-test-password";

const DIRECTORY_MODE = 0o040755;
const FILE_MODE = 0o100644;
const FIXED_MTIME_SECONDS = 1_700_000_000;
const MAX_TEST_FILE_BYTES = 1024 * 1024;

const LARGE_CSV = `id,value\n${Array.from(
  { length: 20_000 },
  (_, index) => `${String(index)},${String(index % 100)}`,
).join("\n")}\n`;

const FILES = new Map<string, Buffer>([
  ["/export/README.md", Buffer.from("# archive\n", "utf8")],
  ["/export/reports/q1.csv", Buffer.from("id,amount\n1,10\n2,20\n", "utf8")],
  ["/export/reports/q2.csv", Buffer.from("id,amount\n3,30\n", "utf8")],
  ["/export/.hidden.txt", Buffer.from("hidden\n", "utf8")],
  ["/export/large.csv", Buffer.from(LARGE_CSV, "utf8")],
]);

const DIRECTORIES = new Set(["/", "/export", "/export/reports"]);

interface FileHandle {
  readonly kind: "file";
  readonly path: string;
}

interface DirectoryHandle {
  readonly kind: "directory";
  readonly entries: readonly FileEntry[];
  index: number;
}

type Handle = FileHandle | DirectoryHandle;

export interface TestSftpServer {
  readonly host: string;
  readonly port: number;
  readonly hostKey: string;
  /** Number of currently open SSH connections. */
  activeConnections(): number;
  /** Destroys active sockets to simulate a mid-transfer network failure. */
  disconnectAll(): void;
  close(): Promise<void>;
}

function normalizePath(input: string): string {
  const segments: string[] = [];
  for (const segment of input.split("/")) {
    if (segment === "" || segment === ".") {
      continue;
    }
    if (segment === "..") {
      segments.pop();
      continue;
    }
    segments.push(segment);
  }
  return `/${segments.join("/")}`;
}

function parentOf(remotePath: string): string {
  const index = remotePath.lastIndexOf("/");
  return index <= 0 ? "/" : remotePath.slice(0, index);
}

function allPaths(): string[] {
  return [...DIRECTORIES, ...FILES.keys()];
}

function directoryAttributes(): Attributes {
  return {
    mode: DIRECTORY_MODE,
    uid: 0,
    gid: 0,
    size: 0,
    atime: FIXED_MTIME_SECONDS,
    mtime: FIXED_MTIME_SECONDS,
  };
}

function fileAttributes(content: Buffer): Attributes {
  return {
    mode: FILE_MODE,
    uid: 0,
    gid: 0,
    size: content.length,
    atime: FIXED_MTIME_SECONDS,
    mtime: FIXED_MTIME_SECONDS,
  };
}

function attributesFor(remotePath: string): Attributes | undefined {
  if (DIRECTORIES.has(remotePath)) {
    return directoryAttributes();
  }
  const content = FILES.get(remotePath);
  return content === undefined ? undefined : fileAttributes(content);
}

function entriesFor(remotePath: string): readonly FileEntry[] | undefined {
  if (!DIRECTORIES.has(remotePath)) {
    return undefined;
  }
  const prefix = remotePath === "/" ? "/" : `${remotePath}/`;
  return allPaths()
    .filter((candidate) => {
      if (candidate === remotePath || !candidate.startsWith(prefix)) {
        return false;
      }
      return !candidate.slice(prefix.length).includes("/");
    })
    .map((candidate) => {
      const attrs = attributesFor(candidate);
      if (attrs === undefined) {
        throw new Error(`Test SFTP fixture is missing attributes for ${candidate}`);
      }
      const filename = candidate.slice(prefix.length);
      return { filename, longname: filename, attrs };
    });
}

function attachSftpHandlers(sftp: SFTPWrapper): void {
  const handles = new Map<number, Handle>();
  let nextHandle = 1;

  const allocate = (handle: Handle): Buffer => {
    const id = nextHandle;
    nextHandle += 1;
    handles.set(id, handle);
    const encoded = Buffer.alloc(4);
    encoded.writeUInt32BE(id, 0);
    return encoded;
  };

  const lookup = (encoded: Buffer): Handle | undefined => {
    if (encoded.length !== 4) {
      return undefined;
    }
    return handles.get(encoded.readUInt32BE(0));
  };

  sftp
    .on("REALPATH", (reqId, requested) => {
      const normalized = normalizePath(requested);
      sftp.name(reqId, [
        { filename: normalized, longname: normalized, attrs: directoryAttributes() },
      ]);
    })
    .on("STAT", (reqId, requested) => {
      const attrs = attributesFor(normalizePath(requested));
      if (attrs === undefined) {
        sftp.status(reqId, utils.sftp.STATUS_CODE.NO_SUCH_FILE);
      } else {
        sftp.attrs(reqId, attrs);
      }
    })
    .on("LSTAT", (reqId, requested) => {
      const attrs = attributesFor(normalizePath(requested));
      if (attrs === undefined) {
        sftp.status(reqId, utils.sftp.STATUS_CODE.NO_SUCH_FILE);
      } else {
        sftp.attrs(reqId, attrs);
      }
    })
    .on("OPENDIR", (reqId, requested) => {
      const entries = entriesFor(normalizePath(requested));
      if (entries === undefined) {
        sftp.status(reqId, utils.sftp.STATUS_CODE.NO_SUCH_FILE);
        return;
      }
      sftp.handle(reqId, allocate({ kind: "directory", entries, index: 0 }));
    })
    .on("READDIR", (reqId, encoded) => {
      const handle = lookup(encoded);
      if (handle === undefined || handle.kind !== "directory") {
        sftp.status(reqId, utils.sftp.STATUS_CODE.FAILURE);
        return;
      }
      if (handle.index >= handle.entries.length) {
        sftp.status(reqId, utils.sftp.STATUS_CODE.EOF);
        return;
      }
      const remaining = handle.entries.slice(handle.index);
      handle.index = handle.entries.length;
      sftp.name(reqId, [...remaining]);
    })
    .on("OPEN", (reqId, requested, flags) => {
      const remotePath = normalizePath(requested);
      const writable = (flags & utils.sftp.OPEN_MODE.WRITE) !== 0;
      const exists = FILES.has(remotePath);
      if (DIRECTORIES.has(remotePath)) {
        sftp.status(reqId, utils.sftp.STATUS_CODE.FAILURE);
        return;
      }
      if (writable) {
        if (exists && (flags & utils.sftp.OPEN_MODE.EXCL) !== 0) {
          sftp.status(reqId, utils.sftp.STATUS_CODE.FAILURE);
          return;
        }
        if (!exists) {
          if ((flags & utils.sftp.OPEN_MODE.CREAT) === 0) {
            sftp.status(reqId, utils.sftp.STATUS_CODE.NO_SUCH_FILE);
            return;
          }
          FILES.set(remotePath, Buffer.alloc(0));
        } else if ((flags & utils.sftp.OPEN_MODE.TRUNC) !== 0) {
          FILES.set(remotePath, Buffer.alloc(0));
        }
        sftp.handle(reqId, allocate({ kind: "file", path: remotePath }));
        return;
      }
      if (!exists) {
        sftp.status(reqId, utils.sftp.STATUS_CODE.NO_SUCH_FILE);
        return;
      }
      sftp.handle(reqId, allocate({ kind: "file", path: remotePath }));
    })
    .on("READ", (reqId, encoded, offset, length) => {
      const handle = lookup(encoded);
      const content = handle?.kind === "file" ? FILES.get(handle.path) : undefined;
      if (content === undefined) {
        sftp.status(reqId, utils.sftp.STATUS_CODE.FAILURE);
        return;
      }
      if (offset >= content.length) {
        sftp.status(reqId, utils.sftp.STATUS_CODE.EOF);
        return;
      }
      sftp.data(reqId, content.subarray(offset, offset + length));
    })
    .on("WRITE", (reqId, encoded, offset, data) => {
      const handle = lookup(encoded);
      if (handle === undefined || handle.kind !== "file") {
        sftp.status(reqId, utils.sftp.STATUS_CODE.FAILURE);
        return;
      }
      const current = FILES.get(handle.path) ?? Buffer.alloc(0);
      const required = Number(offset) + data.length;
      if (!Number.isSafeInteger(required) || required > MAX_TEST_FILE_BYTES) {
        sftp.status(reqId, utils.sftp.STATUS_CODE.FAILURE);
        return;
      }
      const next = Buffer.alloc(required);
      current.copy(next);
      data.copy(next, Number(offset));
      FILES.set(handle.path, next);
      sftp.status(reqId, utils.sftp.STATUS_CODE.OK);
    })
    .on("FSTAT", (reqId, encoded) => {
      const handle = lookup(encoded);
      if (handle === undefined || handle.kind !== "file") {
        sftp.status(reqId, utils.sftp.STATUS_CODE.FAILURE);
        return;
      }
      const content = FILES.get(handle.path);
      if (content === undefined) {
        sftp.status(reqId, utils.sftp.STATUS_CODE.NO_SUCH_FILE);
        return;
      }
      sftp.attrs(reqId, fileAttributes(content));
    })
    .on("CLOSE", (reqId, encoded) => {
      const handle = lookup(encoded);
      if (handle === undefined || encoded.length !== 4) {
        sftp.status(reqId, utils.sftp.STATUS_CODE.FAILURE);
        return;
      }
      handles.delete(encoded.readUInt32BE(0));
      sftp.status(reqId, utils.sftp.STATUS_CODE.OK);
    })
    .on("MKDIR", (reqId, requested) => {
      const remotePath = normalizePath(requested);
      if (DIRECTORIES.has(remotePath) || FILES.has(remotePath)) {
        sftp.status(reqId, utils.sftp.STATUS_CODE.FAILURE);
        return;
      }
      if (!DIRECTORIES.has(parentOf(remotePath))) {
        sftp.status(reqId, utils.sftp.STATUS_CODE.NO_SUCH_FILE);
        return;
      }
      DIRECTORIES.add(remotePath);
      sftp.status(reqId, utils.sftp.STATUS_CODE.OK);
    })
    .on("RMDIR", (reqId, requested) => {
      const remotePath = normalizePath(requested);
      const prefix = `${remotePath}/`;
      const hasChildren = allPaths().some(
        (candidate) => candidate !== remotePath && candidate.startsWith(prefix),
      );
      if (!DIRECTORIES.has(remotePath) || remotePath === "/" || hasChildren) {
        sftp.status(reqId, utils.sftp.STATUS_CODE.FAILURE);
        return;
      }
      DIRECTORIES.delete(remotePath);
      sftp.status(reqId, utils.sftp.STATUS_CODE.OK);
    })
    .on("REMOVE", (reqId, requested) => {
      const remotePath = normalizePath(requested);
      if (!FILES.delete(remotePath)) {
        sftp.status(reqId, utils.sftp.STATUS_CODE.NO_SUCH_FILE);
        return;
      }
      sftp.status(reqId, utils.sftp.STATUS_CODE.OK);
    })
    .on("RENAME", (reqId, from, to) => {
      const source = normalizePath(from);
      const destination = normalizePath(to);
      if (destination === source) {
        sftp.status(reqId, utils.sftp.STATUS_CODE.OK);
        return;
      }
      if (FILES.has(source)) {
        if (DIRECTORIES.has(destination)) {
          sftp.status(reqId, utils.sftp.STATUS_CODE.FAILURE);
          return;
        }
        const content = FILES.get(source);
        if (content === undefined) {
          sftp.status(reqId, utils.sftp.STATUS_CODE.NO_SUCH_FILE);
          return;
        }
        FILES.delete(source);
        FILES.set(destination, content);
      } else if (DIRECTORIES.has(source)) {
        if (DIRECTORIES.has(destination) || FILES.has(destination)) {
          sftp.status(reqId, utils.sftp.STATUS_CODE.FAILURE);
          return;
        }
        const prefix = `${source}/`;
        for (const directory of [...DIRECTORIES]) {
          if (directory === source || directory.startsWith(prefix)) {
            DIRECTORIES.delete(directory);
            DIRECTORIES.add(destination + directory.slice(source.length));
          }
        }
        for (const [file, content] of [...FILES]) {
          if (file.startsWith(prefix)) {
            FILES.delete(file);
            FILES.set(destination + file.slice(source.length), content);
          }
        }
      } else {
        sftp.status(reqId, utils.sftp.STATUS_CODE.NO_SUCH_FILE);
        return;
      }
      sftp.status(reqId, utils.sftp.STATUS_CODE.OK);
    });
}

/** Return a public host key that does not match the test server's key. */
export function createUnrelatedHostKey(): string {
  return utils.generateKeyPairSync("ed25519").public;
}

/** Start the loopback server and resolve once it accepts connections. */
export async function startTestSftpServer(): Promise<TestSftpServer> {
  const host = "127.0.0.1";
  const keys = utils.generateKeyPairSync("ed25519");
  const connections = new Set<Connection>();

  const server = new Server({ hostKeys: [keys.private] }, (connection) => {
    connections.add(connection);
    connection
      .on("authentication", (context) => {
        if (
          context.method === "password" &&
          context.username === TEST_SFTP_USERNAME &&
          context.password === TEST_SFTP_PASSWORD
        ) {
          context.accept();
        } else {
          context.reject(["password"]);
        }
      })
      .on("ready", () => {
        connection.on("session", (accept) => {
          const session = accept();
          session.on("sftp", (acceptSftp) => {
            attachSftpHandlers(acceptSftp());
          });
        });
      })
      .on("close", () => {
        connections.delete(connection);
      })
      .on("error", () => {
        connections.delete(connection);
      });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, host, () => {
      resolve();
    });
  });

  const address = server.address();
  if (address === null || typeof address === "string") {
    server.close();
    throw new Error("Test SFTP server did not bind a TCP port");
  }

  return {
    host,
    port: address.port,
    hostKey: keys.public,
    activeConnections(): number {
      return connections.size;
    },
    disconnectAll(): void {
      for (const connection of connections) {
        const socket = (
          connection as Connection & {
            readonly _sock?: { destroy(): void } | undefined;
          }
        )._sock;
        socket?.destroy();
      }
    },
    async close(): Promise<void> {
      for (const connection of connections) {
        connection.end();
      }
      await new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error) {
            reject(error);
          } else {
            resolve();
          }
        });
      });
    },
  };
}
