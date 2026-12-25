import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { OperationInvoker } from "@rake/connector-sdk";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { stageDatasets, type StagingOptions } from "../src/index.js";
import { createFakeSource } from "./helpers.js";

let tempRoot: string;

beforeEach(async () => {
  tempRoot = await mkdtemp(join(tmpdir(), "rake-query-test-"));
});

afterEach(async () => {
  await rm(tempRoot, { recursive: true, force: true });
});

function options(overrides: Partial<StagingOptions> = {}): StagingOptions {
  return {
    tempRoot,
    maxBytesPerDataset: 4096,
    maxTotalStagedBytes: 8192,
    maxStagingRecords: 100,
    ...overrides,
  };
}

describe("stageDatasets", () => {
  it("streams every dataset to a private file and counts lines", async () => {
    const source = createFakeSource(
      {
        "people.csv": "id,name\n1,Ada\n2,Grace\n",
        "orders.jsonl": '{"id":1}\n{"id":2}\n',
        "nested.json": '[{"id":1}]',
      },
      { chunkSize: 3 },
    );

    const area = await stageDatasets(
      [
        { name: "people", source, sourceName: "local", path: "people.csv", format: "csv" },
        { name: "orders", source, sourceName: "archive", path: "orders.jsonl", format: "jsonl" },
        { name: "nested", source, sourceName: "archive", path: "nested.json", format: "json" },
      ],
      options(),
    );

    try {
      expect(area.staged.map((staged) => staged.fileName)).toEqual([
        "0-people.csv",
        "1-orders.jsonl",
        "2-nested.json",
      ]);
      expect(area.staged[0]?.records).toBe(3);
      expect(area.staged[1]?.records).toBe(2);
      expect(area.staged[2]?.records).toBeUndefined();
      expect(area.totalBytes).toBe(
        (area.staged[0]?.bytes ?? 0) + (area.staged[1]?.bytes ?? 0) + (area.staged[2]?.bytes ?? 0),
      );
      expect(await readFile(area.staged[0]?.filePath ?? "", "utf8")).toBe(
        "id,name\n1,Ada\n2,Grace\n",
      );
      expect(area.directory.startsWith(tempRoot)).toBe(true);
      expect(source.reads).toEqual(["people.csv", "orders.jsonl", "nested.json"]);
    } finally {
      await area.dispose();
    }

    expect(await readdir(tempRoot)).toEqual([]);
  });

  it("counts a final line without a trailing newline", async () => {
    const source = createFakeSource({ "data.csv": "id\n1\n2" });
    const area = await stageDatasets(
      [{ name: "data", source, path: "data.csv", format: "csv" }],
      options(),
    );
    try {
      expect(area.staged[0]?.records).toBe(3);
    } finally {
      await area.dispose();
    }
  });

  it("enforces the per-dataset byte limit and removes the directory", async () => {
    const source = createFakeSource({ "data.csv": "x".repeat(100) });
    await expect(
      stageDatasets(
        [{ name: "data", source, path: "data.csv", format: "csv" }],
        options({
          maxBytesPerDataset: 10,
        }),
      ),
    ).rejects.toMatchObject({ code: "RAKE_LIMIT_EXCEEDED" });
    expect(await readdir(tempRoot)).toEqual([]);
  });

  it("clamps per-dataset maxBytes to the service limit", async () => {
    const source = createFakeSource({ "data.csv": "x".repeat(100) });
    await expect(
      stageDatasets(
        [{ name: "data", source, path: "data.csv", format: "csv", maxBytes: 10_000 }],
        options({ maxBytesPerDataset: 10 }),
      ),
    ).rejects.toMatchObject({ code: "RAKE_LIMIT_EXCEEDED" });
    expect(await readdir(tempRoot)).toEqual([]);
  });

  it("enforces the total staged byte limit", async () => {
    const source = createFakeSource({
      "a.csv": "abcdef",
      "b.csv": "ghijkl",
    });
    await expect(
      stageDatasets(
        [
          { name: "a", source, path: "a.csv", format: "csv" },
          { name: "b", source, path: "b.csv", format: "csv" },
        ],
        options({ maxTotalStagedBytes: 10, maxBytesPerDataset: 100 }),
      ),
    ).rejects.toMatchObject({ code: "RAKE_LIMIT_EXCEEDED" });
    expect(await readdir(tempRoot)).toEqual([]);
  });

  it("enforces the staging line limit", async () => {
    const source = createFakeSource({ "data.csv": "id\n1\n2\n3\n" });
    await expect(
      stageDatasets(
        [{ name: "data", source, path: "data.csv", format: "csv" }],
        options({
          maxStagingRecords: 1,
        }),
      ),
    ).rejects.toMatchObject({ code: "RAKE_LIMIT_EXCEEDED" });
    expect(await readdir(tempRoot)).toEqual([]);
  });

  it("rejects non-binary chunks", async () => {
    const source: OperationInvoker = {
      async execute(): Promise<never> {
        throw new Error("not used");
      },
      stream(): AsyncIterable<unknown> {
        return (async function* (): AsyncGenerator<unknown, void, undefined> {
          yield "not a byte array";
        })();
      },
    };

    await expect(
      stageDatasets([{ name: "data", source, path: "data.csv", format: "csv" }], options()),
    ).rejects.toMatchObject({ code: "RAKE_STAGING_FAILED" });
    expect(await readdir(tempRoot)).toEqual([]);
  });

  it("aborts staging mid-stream and removes the directory", async () => {
    const controller = new AbortController();
    const source = createFakeSource(
      { "data.csv": "x".repeat(500) },
      {
        chunkSize: 1,
        onChunk: (_path, index) => {
          if (index === 3) {
            controller.abort();
          }
        },
      },
    );

    await expect(
      stageDatasets(
        [{ name: "data", source, path: "data.csv", format: "csv" }],
        options({
          signal: controller.signal,
        }),
      ),
    ).rejects.toMatchObject({ code: "RAKE_ABORTED" });
    expect(await readdir(tempRoot)).toEqual([]);
  });

  it("uses a fresh collision-resistant directory per call", async () => {
    const source = createFakeSource({ "data.csv": "id\n1\n" });
    const first = await stageDatasets(
      [{ name: "data", source, path: "data.csv", format: "csv" }],
      options(),
    );
    const second = await stageDatasets(
      [{ name: "data", source, path: "data.csv", format: "csv" }],
      options(),
    );

    expect(first.directory).not.toBe(second.directory);
    expect((await readdir(first.directory)).length).toBe(1);
    expect((await readdir(second.directory)).length).toBe(1);

    await first.dispose();
    await first.dispose();
    await second.dispose();
    expect(await readdir(tempRoot)).toEqual([]);
  });

  it("rejects invalid dataset descriptors before creating a directory", async () => {
    const source = createFakeSource({ "data.csv": "id\n1\n" });
    await expect(
      stageDatasets([{ name: "not a table", source, path: "data.csv", format: "csv" }], options()),
    ).rejects.toMatchObject({ code: "RAKE_QUERY_INVALID" });
    expect(await readdir(tempRoot)).toEqual([]);
  });

  it("rejects duplicate dataset names before creating a directory", async () => {
    const source = createFakeSource({ "a.csv": "id\n1\n", "b.csv": "id\n2\n" });
    await expect(
      stageDatasets(
        [
          { name: "data", source, path: "a.csv", format: "csv" },
          { name: "data", source, path: "b.csv", format: "csv" },
        ],
        options(),
      ),
    ).rejects.toMatchObject({ code: "RAKE_QUERY_INVALID" });
    expect(await readdir(tempRoot)).toEqual([]);
  });
});
