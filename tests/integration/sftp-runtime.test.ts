import {
  createSftpConnector,
  deleteRemotePath,
  listRemoteFiles,
  readRemoteFile,
  writeRemoteFile,
} from "rake-connector-sftp";
import { Rake, RakeError } from "rake-runtime";
import { describe, expect, it } from "vitest";
import { createFakeServer } from "../../packages/connector-sftp/test/fake-transport.js";
import { TEST_HOST_KEY } from "../../packages/connector-sftp/test/helpers.js";

const files = [
  { path: "/export/README.md", content: "# archive\n" },
  { path: "/export/reports/q1.csv", content: "id,amount\n1,10\n2,20\n" },
  { path: "/export/reports/q2.csv", content: "id,amount\n3,30\n" },
];

async function createRuntime(): Promise<{ rake: Rake; requested: string[] }> {
  const fake = createFakeServer({ files, chunkSize: 5 });
  const requested: string[] = [];
  const rake = await Rake.create({
    connectors: [createSftpConnector(fake.factory)],
    sources: {
      archive: {
        connector: "sftp",
        config: {
          host: "sftp.example.test",
          username: "deploy",
          root: "/export",
          passwordSecret: "sftp/password",
          hostKeys: [TEST_HOST_KEY],
        },
      },
    },
    secrets: {
      get(reference: string): string {
        requested.push(reference);
        if (reference === "sftp/password") {
          return "runtime-resolved-secret";
        }
        throw new RakeError("RAKE_CONFIG_INVALID", `Unexpected secret ${reference}`);
      },
    },
  });
  return { rake, requested };
}

function collect(stream: AsyncIterable<Uint8Array>): Promise<string> {
  return (async () => {
    const chunks: Buffer[] = [];
    for await (const chunk of stream) {
      chunks.push(Buffer.from(chunk));
    }
    return Buffer.concat(chunks).toString("utf8");
  })();
}

describe("SFTP end-to-end through the runtime", () => {
  it("connects with a runtime-provided secret and lists recursively", async () => {
    const { rake, requested } = await createRuntime();
    try {
      const source = rake.source("archive");
      expect(source.supports("storage.read")).toBe(true);
      expect(source.supports("storage.write")).toBe(true);
      expect(source.supports("storage.delete")).toBe(true);

      const result = await listRemoteFiles(source, { recursive: true });
      const paths = result.entries.map((entry) => entry.path);
      expect(paths).toContain("README.md");
      expect(paths).toContain("reports/q1.csv");
      expect(paths).toContain("reports/q2.csv");
      expect(requested).toEqual(["sftp/password"]);
    } finally {
      await rake.close();
    }
  });

  it("streams bytes through the runtime", async () => {
    const { rake } = await createRuntime();
    try {
      const text = await collect(
        readRemoteFile(rake.source("archive"), { path: "reports/q1.csv" }),
      );
      expect(text).toBe("id,amount\n1,10\n2,20\n");
    } finally {
      await rake.close();
    }
  });

  it("writes, reads back, and deletes through the runtime", async () => {
    const { rake } = await createRuntime();
    try {
      const source = rake.source("archive");
      const result = await writeRemoteFile(source, {
        path: "generated/out.txt",
        data: "runtime write",
        createParents: true,
      });
      expect(result).toMatchObject({
        path: "generated/out.txt",
        bytesWritten: 13,
        created: true,
        overwritten: false,
      });

      const text = await collect(readRemoteFile(source, { path: "generated/out.txt" }));
      expect(text).toBe("runtime write");

      await deleteRemotePath(source, { path: "generated", recursive: true });
      await expect(source.execute("stat", { path: "generated/out.txt" })).rejects.toMatchObject({
        code: "RAKE_OPERATION_FAILED",
      });
    } finally {
      await rake.close();
    }
  });

  it("routes unsupported operations through the capability gate", async () => {
    const { rake } = await createRuntime();
    try {
      await expect(rake.source("archive").execute("remove", {})).rejects.toMatchObject({
        code: "RAKE_OPERATION_UNSUPPORTED",
      });
    } finally {
      await rake.close();
    }
  });

  it("refuses operations after the runtime is closed", async () => {
    const { rake } = await createRuntime();
    const source = rake.source("archive");
    await listRemoteFiles(source, {});
    await rake.close();
    await expect(collect(readRemoteFile(source, { path: "README.md" }))).rejects.toMatchObject({
      code: "RAKE_RUNTIME_CLOSED",
    });
  });
});
