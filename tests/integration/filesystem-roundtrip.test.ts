import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  deletePath,
  filesystemConnector,
  listFiles,
  readFile,
  writeFile,
} from "rake-connector-filesystem";
import { Rake } from "rake-runtime";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
describe("filesystem end-to-end", () => {
  let root: string;
  let rake: Rake;

  beforeAll(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "rake-integration-"));
    await fs.mkdir(path.join(root, "reports"), { recursive: true });
    await fs.writeFile(path.join(root, "reports", "q1.csv"), "id,amount\n1,10\n2,20\n");
    await fs.writeFile(path.join(root, "README.md"), "# sample\n");

    rake = await Rake.create({
      connectors: [filesystemConnector],
      sources: {
        local: { connector: "filesystem", config: { root } },
      },
    });
  });

  afterAll(async () => {
    await rake.close();
    await fs.rm(root, { recursive: true, force: true });
  });

  it("reports declared capabilities before use", () => {
    const source = rake.source("local");
    expect(source.supports("storage.read")).toBe(true);
    expect(source.supports("storage.write")).toBe(true);
    expect(source.supports("storage.delete")).toBe(true);
  });

  it("lists nested files through the runtime", async () => {
    const result = await listFiles(rake.source("local"), { recursive: true });
    const paths = result.entries.map((entry) => entry.path);
    expect(paths).toContain("README.md");
    expect(paths).toContain("reports/q1.csv");
  });

  it("streams file contents through the runtime", async () => {
    const chunks: Uint8Array[] = [];
    for await (const chunk of readFile(rake.source("local"), { path: "reports/q1.csv" })) {
      chunks.push(chunk);
    }
    const text = Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString("utf8");
    expect(text).toBe("id,amount\n1,10\n2,20\n");
  });

  it("writes, reads back, and deletes through the runtime", async () => {
    const source = rake.source("local");
    const result = await writeFile(source, {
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

    const chunks: Uint8Array[] = [];
    for await (const chunk of readFile(source, { path: "generated/out.txt" })) {
      chunks.push(chunk);
    }
    expect(Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString("utf8")).toBe(
      "runtime write",
    );

    await deletePath(source, { path: "generated", recursive: true });
    await expect(fs.stat(path.join(root, "generated"))).rejects.toMatchObject({ code: "ENOENT" });
  });
});
