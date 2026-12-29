import { mkdir, mkdtemp, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createQueryService, type QueryDataset } from "../src/index.js";
import { collect, createFakeSource, FakeEngine } from "./helpers.js";

let root: string;
let tempRoot: string;
let outside: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "rake-direct-root-"));
  tempRoot = await mkdtemp(join(tmpdir(), "rake-direct-stage-"));
  outside = await mkdtemp(join(tmpdir(), "rake-direct-outside-"));
  await writeFile(join(root, "people.csv"), "id,name\n1,Ada\n2,Grace\n");
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
  await rm(tempRoot, { recursive: true, force: true });
  await rm(outside, { recursive: true, force: true });
});

function directDataset(overrides: Partial<QueryDataset> = {}): QueryDataset {
  return {
    name: "people",
    source: createFakeSource({ "people.csv": "id,name\n1,Ada\n2,Grace\n" }),
    sourceName: "local",
    path: "people.csv",
    directPath: join(root, "people.csv"),
    format: "csv",
    ...overrides,
  };
}

describe("direct local scans", () => {
  it("registers the file in place and reports direct-scan", async () => {
    const source = createFakeSource({ "people.csv": "id,name\n1,Ada\n2,Grace\n" });
    const engine = new FakeEngine({ rows: [{ count: 2 }] });
    const service = createQueryService({
      engine: () => engine,
      tempRoot,
      directScan: { allowedDirectories: [root] },
    });

    try {
      const result = await service.query(
        [directDataset({ source })],
        "SELECT count(*) AS count FROM people",
      );

      expect(result.plan.strategy).toBe("direct-scan");
      expect(result.plan.datasets[0]).toMatchObject({
        name: "people",
        strategy: "direct-scan",
        stagedBytes: 0,
        file: basename(join(root, "people.csv")),
      });
      expect(result.plan.datasets[0]?.directBytes).toBeGreaterThan(0);
      expect(result.plan.datasets[0]?.stagedRecords).toBeUndefined();
      expect(engine.registered[0]).toMatchObject({
        name: "people",
        filePath: await realpath(join(root, "people.csv")),
        format: "csv",
      });
      expect(source.reads).toEqual([]);
      expect(await collect(result.rows)).toEqual([{ count: 2 }]);
      expect(engine.dropped).toEqual(["people"]);
      // Nothing was staged, so no per-query directory was created.
      expect(await readdir(tempRoot)).toEqual([]);
    } finally {
      await service.close();
    }
  });

  it("supports mixed direct and staged datasets", async () => {
    const stagedSource = createFakeSource({ "orders.csv": "id,amount\n1,10\n" });
    const engine = new FakeEngine({ rows: [{ total: 1 }] });
    const service = createQueryService({
      engine: () => engine,
      tempRoot,
      directScan: { allowedDirectories: [root] },
    });

    try {
      const result = await service.query(
        [
          directDataset(),
          {
            name: "orders",
            source: stagedSource,
            sourceName: "archive",
            path: "orders.csv",
            format: "csv",
          },
        ],
        "SELECT 1 AS total",
      );

      expect(result.plan.strategy).toBe("staged-scan");
      expect(result.plan.datasets.map((dataset) => dataset.strategy)).toEqual([
        "direct-scan",
        "staged-scan",
      ]);
      expect(result.plan.datasets[1]?.stagedBytes).toBeGreaterThan(0);
      expect(result.plan.notes.some((note) => /mixed dataset strategies/iu.test(note))).toBe(true);
      expect(stagedSource.reads).toEqual(["orders.csv"]);
      expect(engine.registered.map((table) => table.name)).toEqual(["people", "orders"]);
      await collect(result.rows);
      expect(engine.dropped).toEqual(["people", "orders"]);
    } finally {
      await service.close();
    }
  });

  it("reports direct-scan from explain", async () => {
    const engine = new FakeEngine({ plan: "DIRECT SCAN" });
    const service = createQueryService({
      engine: () => engine,
      tempRoot,
      directScan: { allowedDirectories: [root] },
    });

    try {
      const explained = await service.explain([directDataset()], "SELECT * FROM people");
      expect(explained.enginePlan).toBe("DIRECT SCAN");
      expect(explained.plan.strategy).toBe("direct-scan");
      expect(explained.plan.datasets[0]?.strategy).toBe("direct-scan");
      expect(engine.dropped).toEqual(["people"]);
    } finally {
      await service.close();
    }
  });

  it("rejects directPath without a directScan policy", async () => {
    const engine = new FakeEngine();
    const service = createQueryService({ engine: () => engine, tempRoot });

    try {
      await expect(service.query([directDataset()], "SELECT * FROM people")).rejects.toMatchObject({
        code: "RAKE_QUERY_INVALID",
      });
      expect(engine.registered).toEqual([]);
      expect(await readdir(tempRoot)).toEqual([]);
    } finally {
      await service.close();
    }
  });

  it("rejects a file outside the allowed directories", async () => {
    const target = join(outside, "secret.csv");
    await writeFile(target, "id\n1\n");
    const engine = new FakeEngine();
    const service = createQueryService({
      engine: () => engine,
      tempRoot,
      directScan: { allowedDirectories: [root] },
    });

    try {
      await expect(
        service.query([directDataset({ directPath: target })], "SELECT * FROM people"),
      ).rejects.toMatchObject({ code: "RAKE_QUERY_INVALID" });
      expect(engine.registered).toEqual([]);
    } finally {
      await service.close();
    }
  });

  it("rejects directories and missing files", async () => {
    await mkdir(join(root, "folder"));
    const engine = new FakeEngine();
    const service = createQueryService({
      engine: () => engine,
      tempRoot,
      directScan: { allowedDirectories: [root] },
    });

    try {
      await expect(
        service.query(
          [directDataset({ directPath: join(root, "folder") })],
          "SELECT * FROM people",
        ),
      ).rejects.toMatchObject({ code: "RAKE_QUERY_INVALID" });
      await expect(
        service.query(
          [directDataset({ directPath: join(root, "missing.csv") })],
          "SELECT * FROM people",
        ),
      ).rejects.toMatchObject({ code: "RAKE_QUERY_INVALID" });
      expect(engine.registered).toEqual([]);
    } finally {
      await service.close();
    }
  });

  it("enforces the per-dataset byte limit", async () => {
    const engine = new FakeEngine();
    const service = createQueryService({
      engine: () => engine,
      tempRoot,
      directScan: { allowedDirectories: [root] },
    });

    try {
      await expect(
        service.query([directDataset({ maxBytes: 4 })], "SELECT * FROM people"),
      ).rejects.toMatchObject({ code: "RAKE_LIMIT_EXCEEDED" });
      expect(engine.registered).toEqual([]);
    } finally {
      await service.close();
    }
  });

  it("clamps per-dataset maxBytes to the service limit", async () => {
    const engine = new FakeEngine();
    const service = createQueryService({
      engine: () => engine,
      tempRoot,
      directScan: { allowedDirectories: [root] },
      limits: { maxBytesPerDataset: 4 },
    });

    try {
      await expect(
        service.query([directDataset({ maxBytes: 10_000 })], "SELECT * FROM people"),
      ).rejects.toMatchObject({ code: "RAKE_LIMIT_EXCEEDED" });
      expect(engine.registered).toEqual([]);
    } finally {
      await service.close();
    }
  });

  it("rejects a symlink that escapes an allowed directory", async () => {
    const target = join(outside, "secret.csv");
    await writeFile(target, "id\n1\n");
    const link = join(root, "link.csv");
    try {
      await symlink(target, link);
    } catch (error) {
      // Windows may deny symlink creation without developer mode.
      if (process.platform === "win32") {
        return;
      }
      throw error;
    }

    const engine = new FakeEngine();
    const service = createQueryService({
      engine: () => engine,
      tempRoot,
      directScan: { allowedDirectories: [root] },
    });

    try {
      await expect(
        service.query([directDataset({ directPath: link })], "SELECT * FROM people"),
      ).rejects.toMatchObject({ code: "RAKE_QUERY_INVALID" });
      expect(engine.registered).toEqual([]);
    } finally {
      await service.close();
    }
  });

  it("rejects invalid directScan policies at construction", () => {
    expect(() =>
      createQueryService({
        engine: () => new FakeEngine(),
        directScan: { allowedDirectories: [] },
      }),
    ).toThrowError(expect.objectContaining({ code: "RAKE_QUERY_INVALID" }));
    expect(() =>
      createQueryService({
        engine: () => new FakeEngine(),
        directScan: { allowedDirectories: ["relative/path"] },
      }),
    ).toThrowError(expect.objectContaining({ code: "RAKE_QUERY_INVALID" }));
  });
});
