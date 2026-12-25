import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { filesystemConnector } from "@rake/connector-filesystem";
import { createHostKeyVerifier, ssh2TransportFactory } from "@rake/connector-sftp";
import { Rake } from "@rake/core";
import {
  createQueryService,
  type QueryDataset,
  type QueryRow,
  type QueryService,
} from "@rake/query";
import { createDuckDBQueryEngine } from "@rake/query-duckdb";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  startTestSftpServer,
  TEST_SFTP_PASSWORD,
  TEST_SFTP_USERNAME,
  type TestSftpServer,
} from "../../packages/connector-sftp/test/real-server.js";

const PEOPLE = "id,name\n1,Ada\n2,Grace\n3,Linus\n";
const ABORT_CYCLES = 50;
const EARLY_CLOSE_CYCLES = 25;

function collect(rows: AsyncIterable<QueryRow>): Promise<QueryRow[]> {
  return (async () => {
    const collected: QueryRow[] = [];
    for await (const row of rows) {
      collected.push(row);
    }
    return collected;
  })();
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error("Timed out waiting for the expected state");
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function collectBytes(stream: AsyncIterable<Uint8Array>): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

describe("resource reuse under repeated cancellation", () => {
  let root: string;
  let stagingRoot: string;
  let rake: Rake;
  let service: QueryService;
  let people: QueryDataset;
  let server: TestSftpServer;

  beforeAll(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "rake-reuse-"));
    stagingRoot = await fs.mkdtemp(path.join(os.tmpdir(), "rake-reuse-staging-"));
    await fs.writeFile(path.join(root, "people.csv"), PEOPLE);

    rake = await Rake.create({
      connectors: [filesystemConnector],
      sources: {
        local: { connector: "filesystem", config: { root } },
      },
    });
    service = createQueryService({
      engine: () => createDuckDBQueryEngine({ allowedDirectories: [stagingRoot] }),
      tempRoot: stagingRoot,
    });
    people = {
      name: "people",
      source: rake.source("local"),
      sourceName: "local",
      path: "people.csv",
      format: "csv",
    };

    server = await startTestSftpServer();
  });

  afterAll(async () => {
    await service.close();
    await rake.close();
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(stagingRoot, { recursive: true, force: true });
    await server.close();
  });

  it("removes staging and stays usable across 50 aborted queries", async () => {
    for (let index = 0; index < ABORT_CYCLES; index += 1) {
      const controller = new AbortController();
      // A cross join large enough that the query cannot finish before abort.
      const result = await service.query(
        [people],
        "SELECT count(*) AS n FROM people a, range(200000) b, range(200000) c",
        [],
        { signal: controller.signal },
      );

      controller.abort();
      await expect(collect(result.rows)).rejects.toMatchObject({ code: "RAKE_ABORTED" });
      expect(await fs.readdir(stagingRoot)).toEqual([]);
    }

    const final = await service.query([people], "SELECT count(*) AS n FROM people");
    expect(await collect(final.rows)).toEqual([{ n: 3n }]);
  });

  it("removes staging across 25 early consumer exits", async () => {
    for (let index = 0; index < EARLY_CLOSE_CYCLES; index += 1) {
      const result = await service.query([people], "SELECT * FROM people ORDER BY id");
      for await (const row of result.rows) {
        expect(row).toEqual({ id: 1n, name: "Ada" });
        break;
      }
      expect(await fs.readdir(stagingRoot)).toEqual([]);
    }

    const final = await service.query([people], "SELECT count(*) AS n FROM people");
    expect(await collect(final.rows)).toEqual([{ n: 3n }]);
  });

  it("reuses one SFTP connection across 50 aborted reads", async () => {
    const transport = ssh2TransportFactory({
      host: server.host,
      port: server.port,
      username: TEST_SFTP_USERNAME,
      password: TEST_SFTP_PASSWORD,
      readyTimeoutMs: 10_000,
      hostVerifier: createHostKeyVerifier({ hostKeys: [server.hostKey] }),
    });

    try {
      await transport.connect();
      expect(server.activeConnections()).toBe(1);

      for (let index = 0; index < ABORT_CYCLES; index += 1) {
        const controller = new AbortController();
        const iterator = transport
          .createReadStream("/export/large.csv", {
            signal: controller.signal,
            highWaterMark: 64,
          })
          [Symbol.asyncIterator]();

        const first = await iterator.next();
        expect(first.done).toBe(false);
        controller.abort();
        await expect(iterator.next()).rejects.toThrow(/aborted|destroy/iu);
        expect(server.activeConnections()).toBe(1);
      }

      await expect(
        collectBytes(
          transport.createReadStream("/export/README.md", {
            signal: new AbortController().signal,
            highWaterMark: 64,
          }),
        ),
      ).resolves.toBe("# archive\n");
      expect(server.activeConnections()).toBe(1);
    } finally {
      await transport.close();
    }

    await waitFor(() => server.activeConnections() === 0);
  });
});
