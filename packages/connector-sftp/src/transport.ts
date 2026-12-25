import { finished } from "node:stream/promises";
import { RakeError } from "@rake/connector-sdk";
import type { ConnectConfig, FileEntryWithStats, SFTPWrapper, Stats } from "ssh2";
import ssh2 from "ssh2";

/**
 * A minimal SFTP transport boundary.
 *
 * The connector talks only to this interface. The production implementation
 * wraps `ssh2`; tests inject an in-memory implementation, so no real server or
 * network is required to verify behaviour.
 */

export interface SftpAttributes {
  readonly size: number;
  readonly mode: number;
  /** Modification time in epoch milliseconds. */
  readonly mtimeMs: number;
  isDirectory(): boolean;
  isFile(): boolean;
  isSymbolicLink(): boolean;
}

export interface SftpDirectoryEntry {
  readonly filename: string;
  readonly attrs: SftpAttributes;
}

export interface SftpReadOptions {
  readonly start?: number | undefined;
  readonly end?: number | undefined;
  readonly highWaterMark: number;
  readonly signal: AbortSignal;
}

export interface SftpWriteOptions {
  /** Replace an existing file when true; fail when false. */
  readonly overwrite: boolean;
  readonly highWaterMark: number;
  readonly signal: AbortSignal;
}

export interface SftpRenameOptions {
  /** Replace an existing destination when true. */
  readonly overwrite: boolean;
  readonly signal: AbortSignal;
}

/**
 * Connection options after secret resolution. This object can contain
 * credentials, so it must never be logged or placed in error context.
 */
export interface SftpConnectOptions {
  readonly host: string;
  readonly port: number;
  readonly username: string;
  readonly readyTimeoutMs: number;
  readonly hostVerifier: (key: Buffer) => boolean;
  readonly password?: string | undefined;
  readonly privateKey?: string | undefined;
  readonly passphrase?: string | undefined;
}

export interface SftpTransport {
  connect(): Promise<void>;
  readdir(remotePath: string): Promise<readonly SftpDirectoryEntry[]>;
  lstat(remotePath: string): Promise<SftpAttributes>;
  stat(remotePath: string): Promise<SftpAttributes>;
  realpath(remotePath: string): Promise<string>;
  createReadStream(remotePath: string, options: SftpReadOptions): AsyncIterable<Uint8Array>;
  writeFile(remotePath: string, data: Uint8Array, options: SftpWriteOptions): Promise<void>;
  mkdir(remotePath: string): Promise<void>;
  unlink(remotePath: string): Promise<void>;
  rmdir(remotePath: string): Promise<void>;
  rename(oldPath: string, newPath: string, options: SftpRenameOptions): Promise<void>;
  close(): Promise<void>;
}

export type SftpTransportFactory = (options: SftpConnectOptions) => SftpTransport;

function toAttributes(stats: Stats): SftpAttributes {
  return {
    size: stats.size,
    mode: stats.mode,
    mtimeMs: stats.mtime * 1000,
    isDirectory: () => stats.isDirectory(),
    isFile: () => stats.isFile(),
    isSymbolicLink: () => stats.isSymbolicLink(),
  };
}

function callSftp<T>(
  invoke: (callback: (error: Error | undefined, value: T) => void) => void,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    invoke((error, value) => {
      if (error === undefined) {
        resolve(value);
      } else {
        reject(error);
      }
    });
  });
}

function callSftpVoid(invoke: (callback: (error?: Error | null) => void) => void): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    invoke((error) => {
      if (error === undefined || error === null) {
        resolve();
      } else {
        reject(error);
      }
    });
  });
}

/**
 * True when the server rejected an extended request because it does not
 * implement `posix-rename@openssh.com`. `ssh2` also throws synchronously when
 * the extension was not advertised in the handshake.
 */
function isUnsupportedExtension(error: unknown): boolean {
  if (typeof error !== "object" || error === null) {
    return false;
  }
  if ("code" in error && (error as { code?: unknown }).code === 8) {
    return true;
  }
  const message = (error as { message?: unknown }).message;
  return typeof message === "string" && /not support|unsupported|extended request/iu.test(message);
}

class Ssh2Transport implements SftpTransport {
  readonly #options: SftpConnectOptions;
  #client: ssh2.Client | undefined;
  #sftp: SFTPWrapper | undefined;
  #lastError: Error | undefined;

  constructor(options: SftpConnectOptions) {
    this.#options = options;
  }

  async connect(): Promise<void> {
    if (this.#client !== undefined) {
      return;
    }
    const client = new ssh2.Client();
    this.#client = client;
    // A permanent listener prevents an unhandled 'error' event after connect.
    client.on("error", (error: Error) => {
      this.#lastError = error;
    });

    const connectOptions: ConnectConfig = {
      host: this.#options.host,
      port: this.#options.port,
      username: this.#options.username,
      readyTimeout: this.#options.readyTimeoutMs,
      hostVerifier: this.#options.hostVerifier,
      ...(this.#options.password === undefined ? {} : { password: this.#options.password }),
      ...(this.#options.privateKey === undefined ? {} : { privateKey: this.#options.privateKey }),
      ...(this.#options.passphrase === undefined ? {} : { passphrase: this.#options.passphrase }),
    };

    try {
      await new Promise<void>((resolve, reject) => {
        const onReady = (): void => {
          cleanup();
          resolve();
        };
        const onError = (error: Error): void => {
          cleanup();
          reject(error);
        };
        const cleanup = (): void => {
          client.removeListener("ready", onReady);
          client.removeListener("error", onError);
        };
        client.once("ready", onReady);
        client.once("error", onError);
        client.connect(connectOptions);
      });

      this.#sftp = await new Promise<SFTPWrapper>((resolve, reject) => {
        client.sftp((error, sftp) => {
          if (error === undefined) {
            resolve(sftp);
          } else {
            reject(error);
          }
        });
      });
    } catch (error) {
      this.#client = undefined;
      this.#sftp = undefined;
      client.end();
      throw error;
    }
  }

  async readdir(remotePath: string): Promise<readonly SftpDirectoryEntry[]> {
    const sftp = this.#requireSession();
    const entries = await callSftp<FileEntryWithStats[]>((callback) => {
      sftp.readdir(remotePath, callback);
    });
    return entries.map((entry) => ({
      filename: entry.filename,
      attrs: toAttributes(entry.attrs),
    }));
  }

  lstat(remotePath: string): Promise<SftpAttributes> {
    return this.#statCall(remotePath, "lstat");
  }

  stat(remotePath: string): Promise<SftpAttributes> {
    return this.#statCall(remotePath, "stat");
  }

  realpath(remotePath: string): Promise<string> {
    const sftp = this.#requireSession();
    return callSftp<string>((callback) => {
      sftp.realpath(remotePath, callback);
    });
  }

  createReadStream(remotePath: string, options: SftpReadOptions): AsyncIterable<Uint8Array> {
    const sftp = this.#requireSession();
    const stream = sftp.createReadStream(remotePath, {
      highWaterMark: options.highWaterMark,
      ...(options.start === undefined ? {} : { start: options.start }),
      ...(options.end === undefined ? {} : { end: options.end }),
    });

    const onAbort = (): void => {
      stream.destroy(new Error("SFTP read aborted"));
    };
    if (options.signal.aborted) {
      onAbort();
    } else {
      options.signal.addEventListener("abort", onAbort, { once: true });
    }

    return (async function* (): AsyncGenerator<Uint8Array, void, undefined> {
      try {
        for await (const chunk of stream as AsyncIterable<Buffer>) {
          yield chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
        }
      } finally {
        options.signal.removeEventListener("abort", onAbort);
        // ssh2 sends a close request for the open handle when the stream is
        // destroyed. If the SSH channel is torn down before the server answers,
        // ssh2 throws from its own channel-close handler. Wait for the stream to
        // close, bounded so a dead connection cannot hang the read.
        const closed = finished(stream).catch(() => undefined);
        stream.destroy();
        let timer: NodeJS.Timeout | undefined;
        try {
          await Promise.race([
            closed,
            new Promise<void>((resolve) => {
              timer = setTimeout(resolve, 1_000);
              timer.unref();
            }),
          ]);
        } finally {
          if (timer !== undefined) {
            clearTimeout(timer);
          }
        }
      }
    })();
  }

  async writeFile(remotePath: string, data: Uint8Array, options: SftpWriteOptions): Promise<void> {
    const sftp = this.#requireSession();
    if (options.signal.aborted) {
      throw new RakeError("RAKE_ABORTED", "SFTP write was aborted");
    }

    const stream = sftp.createWriteStream(remotePath, {
      flags: options.overwrite ? "w" : "wx",
      mode: 0o600,
      highWaterMark: options.highWaterMark,
    });
    const onAbort = (): void => {
      stream.destroy();
    };
    options.signal.addEventListener("abort", onAbort, { once: true });

    try {
      const done = finished(stream);
      stream.end(Buffer.from(data));
      await done;
      if (options.signal.aborted) {
        throw new RakeError("RAKE_ABORTED", "SFTP write was aborted");
      }
      const writtenBytes = (stream as unknown as { bytesWritten?: number }).bytesWritten;
      if (writtenBytes !== undefined && writtenBytes !== data.byteLength) {
        throw new RakeError(
          "RAKE_OPERATION_FAILED",
          "SFTP write transferred fewer bytes than expected",
          {
            context: {
              expectedBytes: data.byteLength,
              writtenBytes,
            },
          },
        );
      }
    } catch (error) {
      if (options.signal.aborted) {
        throw new RakeError("RAKE_ABORTED", "SFTP write was aborted", { cause: error });
      }
      throw error;
    } finally {
      options.signal.removeEventListener("abort", onAbort);
      if (!stream.destroyed) {
        stream.destroy();
      }
    }
  }

  async mkdir(remotePath: string): Promise<void> {
    const sftp = this.#requireSession();
    await callSftpVoid((callback) => {
      sftp.mkdir(remotePath, callback);
    });
  }

  async unlink(remotePath: string): Promise<void> {
    const sftp = this.#requireSession();
    await callSftpVoid((callback) => {
      sftp.unlink(remotePath, callback);
    });
  }

  async rmdir(remotePath: string): Promise<void> {
    const sftp = this.#requireSession();
    await callSftpVoid((callback) => {
      sftp.rmdir(remotePath, callback);
    });
  }

  async rename(oldPath: string, newPath: string, options: SftpRenameOptions): Promise<void> {
    const sftp = this.#requireSession();
    if (options.signal.aborted) {
      throw new RakeError("RAKE_ABORTED", "SFTP rename was aborted");
    }

    if (options.overwrite) {
      try {
        await callSftpVoid((callback) => {
          sftp.ext_openssh_rename(oldPath, newPath, callback);
        });
        return;
      } catch (error) {
        if (!isUnsupportedExtension(error)) {
          throw error;
        }
        // Without the OpenSSH extension, remove the destination first. This is
        // not atomic, but it keeps replace working on plain SFTPv3 servers.
        await callSftpVoid((callback) => {
          sftp.unlink(newPath, callback);
        }).catch(() => undefined);
      }
    }

    await callSftpVoid((callback) => {
      sftp.rename(oldPath, newPath, callback);
    });
  }

  async close(): Promise<void> {
    const client = this.#client;
    this.#client = undefined;
    this.#sftp = undefined;
    this.#lastError = undefined;
    if (client === undefined) {
      return;
    }
    await new Promise<void>((resolve) => {
      let settled = false;
      let timer: NodeJS.Timeout | undefined;
      const finish = (): void => {
        if (settled) {
          return;
        }
        settled = true;
        if (timer !== undefined) {
          clearTimeout(timer);
        }
        resolve();
      };
      client.once("close", finish);
      client.once("error", finish);
      timer = setTimeout(finish, 1_000);
      timer.unref();
      client.end();
    });
  }

  #statCall(remotePath: string, method: "stat" | "lstat"): Promise<SftpAttributes> {
    const sftp = this.#requireSession();
    return callSftp<Stats>((callback) => {
      sftp[method](remotePath, callback);
    }).then(toAttributes);
  }

  #requireSession(): SFTPWrapper {
    if (this.#lastError !== undefined) {
      throw new RakeError("RAKE_CONNECTION_FAILED", "SFTP connection is no longer usable", {
        cause: this.#lastError,
      });
    }
    const sftp = this.#sftp;
    if (sftp === undefined) {
      throw new RakeError("RAKE_CONNECTION_FAILED", "SFTP session is not connected");
    }
    return sftp;
  }
}

/** Production transport factory backed by ssh2. */
export const ssh2TransportFactory: SftpTransportFactory = (options) => new Ssh2Transport(options);
