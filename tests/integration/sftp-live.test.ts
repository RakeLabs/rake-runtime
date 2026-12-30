import {
  deleteRemotePath,
  listRemoteFiles,
  readRemoteFile,
  sftpConnector,
  statRemoteFile,
  writeRemoteFile,
} from "rake-connector-sftp";
import { Rake } from "rake-runtime";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const host = process.env.RAKE_SFTP_TEST_HOST;
const username = process.env.RAKE_SFTP_TEST_USER;
const hostKey = process.env.RAKE_SFTP_TEST_HOST_KEY;
const password = process.env.RAKE_SFTP_TEST_PASSWORD;
const privateKey = process.env.RAKE_SFTP_TEST_PRIVATE_KEY;

const enabled =
  host !== undefined &&
  host.length > 0 &&
  username !== undefined &&
  username.length > 0 &&
  hostKey !== undefined &&
  hostKey.length > 0 &&
  (password !== undefined || privateKey !== undefined);

const describeLive = enabled ? describe : describe.skip;
const PASSWORD_SECRET = "sftp/test-password";
const PRIVATE_KEY_SECRET = "sftp/test-private-key";

describeLive("SFTP connector against a live server", () => {
  let rake: Rake | undefined;

  beforeAll(async () => {
    if (
      host === undefined ||
      username === undefined ||
      hostKey === undefined ||
      (password === undefined && privateKey === undefined)
    ) {
      throw new Error("Live SFTP test was not configured");
    }

    const config: Record<string, unknown> = {
      host,
      username,
      root: process.env.RAKE_SFTP_TEST_ROOT ?? "/",
      hostKeys: [hostKey],
    };
    if (process.env.RAKE_SFTP_TEST_PORT !== undefined) {
      config.port = Number(process.env.RAKE_SFTP_TEST_PORT);
    }
    if (password !== undefined) {
      config.passwordSecret = PASSWORD_SECRET;
    } else {
      config.privateKeySecret = PRIVATE_KEY_SECRET;
    }

    rake = await Rake.create({
      connectors: [sftpConnector],
      sources: {
        archive: { connector: "sftp", config },
      },
      secrets: {
        get(reference: string): string {
          if (reference === PASSWORD_SECRET && password !== undefined) {
            return password;
          }
          if (reference === PRIVATE_KEY_SECRET && privateKey !== undefined) {
            return privateKey;
          }
          throw new Error(`Unexpected secret reference ${reference}`);
        },
      },
    });
  });

  afterAll(async () => {
    if (rake !== undefined) {
      await rake.close();
    }
  });

  it("verifies the pinned host key, reports health, and lists the configured root", async () => {
    if (rake === undefined) {
      throw new Error("Live SFTP test was not initialized");
    }
    const source = rake.source("archive");

    const health = await source.healthCheck();
    expect(health.status).toBe("healthy");

    const listing = await listRemoteFiles(source, {});
    expect(Array.isArray(listing.entries)).toBe(true);

    const file =
      listing.entries.find((entry) => entry.type === "file" && entry.name.endsWith(".pub")) ??
      listing.entries.find((entry) => entry.type === "file");
    if (file !== undefined) {
      const stat = await statRemoteFile(source, { path: file.path });
      expect(stat).toMatchObject({ path: file.path, type: "file", size: file.size });

      if (stat.size > 0) {
        // SFTP ranges are inclusive, unlike the filesystem connector's end.
        const end = Math.min(stat.size, 64) - 1;
        const chunks: Uint8Array[] = [];
        for await (const chunk of readRemoteFile(source, {
          path: file.path,
          start: 0,
          end,
        })) {
          chunks.push(chunk);
        }
        expect(Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)))).toHaveLength(end + 1);
      }
    }
  });

  it("writes, reads back, and deletes a synthetic file", async () => {
    if (rake === undefined) {
      throw new Error("Live SFTP test was not initialized");
    }
    const source = rake.source("archive");
    const name = `rake-e2e-${randomUUID()}.txt`;
    const content = `rake live write ${randomUUID()}\n`;

    try {
      const written = await writeRemoteFile(source, {
        path: name,
        data: content,
        encoding: "utf8",
        atomic: true,
      });
      expect(written).toMatchObject({
        path: name,
        bytesWritten: Buffer.byteLength(content),
        created: true,
        overwritten: false,
      });

      const stat = await statRemoteFile(source, { path: name });
      expect(stat).toMatchObject({ path: name, type: "file", size: Buffer.byteLength(content) });

      const chunks: Uint8Array[] = [];
      for await (const chunk of readRemoteFile(source, { path: name })) {
        chunks.push(chunk);
      }
      expect(Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString("utf8")).toBe(
        content,
      );

      const replaced = await writeRemoteFile(source, {
        path: name,
        data: "replaced\n",
        overwrite: true,
      });
      expect(replaced).toMatchObject({ created: false, overwritten: true });
    } finally {
      await deleteRemotePath(source, { path: name, missingOk: true });
    }

    const listing = await listRemoteFiles(source, {});
    expect(listing.entries.map((entry) => entry.path)).not.toContain(name);
  });
});
