import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  createHostKeyVerifier,
  deleteRemotePath,
  listRemoteFiles,
  readRemoteFile,
  sftpConnector,
  ssh2TransportFactory,
  statRemoteFile,
  writeRemoteFile,
} from "rake-connector-sftp";
import { Rake } from "rake-runtime";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createUnrelatedHostKey,
  startTestSftpServer,
  TEST_SFTP_PASSWORD,
  TEST_SFTP_USERNAME,
  type TestSftpServer,
} from "../../packages/connector-sftp/test/real-server.js";

let server: TestSftpServer;

function verifierFor(hostKey: string): (key: Buffer) => boolean {
  return createHostKeyVerifier({ hostKeys: [hostKey] });
}

async function collect(stream: AsyncIterable<Uint8Array>): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

beforeAll(async () => {
  server = await startTestSftpServer();
});

afterAll(async () => {
  await server.close();
});

describe("ssh2 transport against a loopback SFTP server", () => {
  it("verifies the pinned host key, lists, stats, and streams ranged reads", async () => {
    const transport = ssh2TransportFactory({
      host: server.host,
      port: server.port,
      username: TEST_SFTP_USERNAME,
      password: TEST_SFTP_PASSWORD,
      readyTimeoutMs: 10_000,
      hostVerifier: verifierFor(server.hostKey),
    });

    try {
      await transport.connect();

      await expect(transport.realpath("/export")).resolves.toBe("/export");
      const root = await transport.lstat("/export");
      expect(root.isDirectory()).toBe(true);
      const file = await transport.stat("/export/reports/q1.csv");
      expect(file.isFile()).toBe(true);
      expect(file.size).toBe(Buffer.byteLength("id,amount\n1,10\n2,20\n"));

      const entries = await transport.readdir("/export");
      const names = entries.map((entry) => entry.filename);
      expect(names).toContain("README.md");
      expect(names).toContain("reports");

      const signal = new AbortController().signal;
      await expect(
        collect(
          transport.createReadStream("/export/README.md", {
            highWaterMark: 4,
            signal,
          }),
        ),
      ).resolves.toBe("# archive\n");
      await expect(
        collect(
          transport.createReadStream("/export/reports/q1.csv", {
            start: 0,
            end: 8,
            highWaterMark: 3,
            signal,
          }),
        ),
      ).resolves.toBe("id,amount");
    } finally {
      await transport.close();
    }
  });

  it("refuses a server whose host key is not pinned", async () => {
    const transport = ssh2TransportFactory({
      host: server.host,
      port: server.port,
      username: TEST_SFTP_USERNAME,
      password: TEST_SFTP_PASSWORD,
      readyTimeoutMs: 10_000,
      hostVerifier: verifierFor(createUnrelatedHostKey()),
    });

    await expect(transport.connect()).rejects.toThrow();
  });

  it("writes, replaces, renames, and deletes files over a real handshake", async () => {
    const transport = ssh2TransportFactory({
      host: server.host,
      port: server.port,
      username: TEST_SFTP_USERNAME,
      password: TEST_SFTP_PASSWORD,
      readyTimeoutMs: 10_000,
      hostVerifier: verifierFor(server.hostKey),
    });
    const directory = `/export/write-${randomUUID()}`;
    const file = `${directory}/note.txt`;
    const signal = new AbortController().signal;

    try {
      await transport.connect();
      await transport.mkdir(directory);

      await transport.writeFile(file, Buffer.from("hello"), {
        overwrite: false,
        highWaterMark: 4,
        signal,
      });
      const created = await transport.stat(file);
      expect(created.isFile()).toBe(true);
      expect(created.size).toBe(5);

      await expect(
        transport.writeFile(file, Buffer.from("again"), {
          overwrite: false,
          highWaterMark: 4,
          signal,
        }),
      ).rejects.toThrow();

      await transport.writeFile(file, Buffer.from("replaced!"), {
        overwrite: true,
        highWaterMark: 3,
        signal,
      });
      await expect(
        collect(transport.createReadStream(file, { signal, highWaterMark: 4 })),
      ).resolves.toBe("replaced!");

      const moved = `${directory}/moved.txt`;
      await transport.rename(file, moved, { overwrite: false, signal });
      await expect(transport.stat(file)).rejects.toThrow();

      await transport.writeFile(`${directory}/other.txt`, Buffer.from("other"), {
        overwrite: false,
        highWaterMark: 4,
        signal,
      });
      // The loopback server does not implement posix-rename, so this exercises
      // the transport's unlink-plus-rename fallback.
      await transport.rename(moved, `${directory}/other.txt`, { overwrite: true, signal });
      await expect(
        collect(transport.createReadStream(`${directory}/other.txt`, { signal, highWaterMark: 4 })),
      ).resolves.toBe("replaced!");

      await transport.unlink(`${directory}/other.txt`);
      await expect(transport.stat(`${directory}/other.txt`)).rejects.toThrow();
      await transport.rmdir(directory);
      await expect(transport.stat(directory)).rejects.toThrow();
    } finally {
      await transport.close();
    }
  });
});

describe("SFTP connector against a loopback SFTP server", () => {
  it("trusts the loopback server through a known_hosts file", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "rake-sftp-known-hosts-"));
    try {
      const file = path.join(directory, "known_hosts");
      await writeFile(file, `[${server.host}]:${String(server.port)} ${server.hostKey}\n`, "utf8");

      const rake = await Rake.create({
        connectors: [sftpConnector],
        sources: {
          archive: {
            connector: "sftp",
            config: {
              host: server.host,
              port: server.port,
              username: TEST_SFTP_USERNAME,
              root: "/export",
              passwordSecret: "sftp/password",
              knownHostsFile: file,
            },
          },
        },
        secrets: {
          get(reference: string): string {
            if (reference === "sftp/password") {
              return TEST_SFTP_PASSWORD;
            }
            throw new Error(`Unexpected secret reference ${reference}`);
          },
        },
      });

      try {
        const source = rake.source("archive");
        expect((await source.healthCheck()).status).toBe("healthy");
        const listing = await listRemoteFiles(source, { recursive: false });
        expect(listing.entries.map((entry) => entry.name)).toContain("README.md");
      } finally {
        await rake.close();
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("writes and recursively deletes through the runtime over a real handshake", async () => {
    const rake = await Rake.create({
      connectors: [sftpConnector],
      sources: {
        archive: {
          connector: "sftp",
          config: {
            host: server.host,
            port: server.port,
            username: TEST_SFTP_USERNAME,
            root: "/export",
            passwordSecret: "sftp/password",
            hostKeys: [server.hostKey],
          },
        },
      },
      secrets: {
        get(reference: string): string {
          if (reference === "sftp/password") {
            return TEST_SFTP_PASSWORD;
          }
          throw new Error(`Unexpected secret reference ${reference}`);
        },
      },
    });
    const directory = `generated-${randomUUID()}`;
    const file = `${directory}/nested/report.csv`;
    const initial = "id,amount\n1,10\n2,20\n";

    try {
      const source = rake.source("archive");
      const created = await writeRemoteFile(source, {
        path: file,
        data: initial,
        createParents: true,
      });
      expect(created).toEqual({
        path: file,
        bytesWritten: Buffer.byteLength(initial),
        created: true,
        overwritten: false,
      });
      await expect(collect(readRemoteFile(source, { path: file }))).resolves.toBe(initial);

      await expect(writeRemoteFile(source, { path: file, data: "again\n" })).rejects.toMatchObject({
        code: "RAKE_OPERATION_FAILED",
      });

      const replacement = "id,amount\n3,30\n";
      const overwritten = await writeRemoteFile(source, {
        path: file,
        data: replacement,
        overwrite: true,
      });
      expect(overwritten).toEqual({
        path: file,
        bytesWritten: Buffer.byteLength(replacement),
        created: false,
        overwritten: true,
      });
      await expect(collect(readRemoteFile(source, { path: file }))).resolves.toBe(replacement);
      const stats = await statRemoteFile(source, { path: file });
      expect(stats.type).toBe("file");
      expect(stats.size).toBe(Buffer.byteLength(replacement));

      await expect(deleteRemotePath(source, { path: directory, recursive: true })).resolves.toEqual(
        { path: directory, deleted: true },
      );
      await expect(statRemoteFile(source, { path: file })).rejects.toThrow();
    } finally {
      await rake.close();
    }
  });

  it("fails a read when the connection drops mid-transfer", async () => {
    const rake = await Rake.create({
      connectors: [sftpConnector],
      sources: {
        archive: {
          connector: "sftp",
          config: {
            host: server.host,
            port: server.port,
            username: TEST_SFTP_USERNAME,
            root: "/export",
            passwordSecret: "sftp/password",
            hostKeys: [server.hostKey],
          },
        },
      },
      secrets: {
        get(reference: string): string {
          if (reference === "sftp/password") {
            return TEST_SFTP_PASSWORD;
          }
          throw new Error(`Unexpected secret reference ${reference}`);
        },
      },
    });

    try {
      const iterator = readRemoteFile(rake.source("archive"), {
        path: "large.csv",
      })[Symbol.asyncIterator]();
      const first = await iterator.next();
      expect(first.done).toBe(false);

      server.disconnectAll();

      let failure: unknown;
      for (let index = 0; index < 500; index += 1) {
        try {
          const next = await iterator.next();
          if (next.done === true) {
            break;
          }
        } catch (error) {
          failure = error;
          break;
        }
      }
      expect(failure).toMatchObject({ code: "RAKE_OPERATION_FAILED" });
      await iterator.return?.();
    } finally {
      await rake.close();
    }
  });

  it("connects through the runtime, lists recursively, and reads a file", async () => {
    const requested: string[] = [];
    const rake = await Rake.create({
      connectors: [sftpConnector],
      sources: {
        archive: {
          connector: "sftp",
          config: {
            host: server.host,
            port: server.port,
            username: TEST_SFTP_USERNAME,
            root: "/export",
            passwordSecret: "sftp/password",
            hostKeys: [server.hostKey],
          },
        },
      },
      secrets: {
        get(reference: string): string {
          requested.push(reference);
          if (reference === "sftp/password") {
            return TEST_SFTP_PASSWORD;
          }
          throw new Error(`Unexpected secret reference ${reference}`);
        },
      },
    });

    try {
      const source = rake.source("archive");
      expect((await source.healthCheck()).status).toBe("healthy");

      const listing = await listRemoteFiles(source, { recursive: true });
      const paths = listing.entries.map((entry) => entry.path);
      expect(paths).toContain("README.md");
      expect(paths).toContain("reports/q1.csv");
      expect(paths).toContain("reports/q2.csv");
      expect(paths).not.toContain(".hidden.txt");

      const reports = await statRemoteFile(source, { path: "reports" });
      expect(reports.type).toBe("directory");

      await expect(collect(readRemoteFile(source, { path: "reports/q1.csv" }))).resolves.toBe(
        "id,amount\n1,10\n2,20\n",
      );
      expect(requested).toEqual(["sftp/password"]);
    } finally {
      await rake.close();
    }
  });
});
