import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RakeError } from "@rake/connector-sdk";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createQueryService, type QueryDataset } from "../src/index.js";
import { collect, createFakeSource, FakeEngine } from "./helpers.js";

const CSV = "id,name\n1,Ada\n2,Grace\n";

let tempRoot: string;

beforeEach(async () => {
  tempRoot = await mkdtemp(join(tmpdir(), "rake-service-test-"));
});

afterEach(async () => {
  await rm(tempRoot, { recursive: true, force: true });
});

function dataset(source = createFakeSource({ "people.csv": CSV })): QueryDataset {
  return {
    name: "people",
    source,
    sourceName: "local",
    path: "people.csv",
    format: "csv",
  };
}

describe("QueryService", () => {
  it("stages, registers, streams, and cleans up", async () => {
    const engine = new FakeEngine({ rows: [{ name: "Ada" }, { name: "Grace" }] });
    const service = createQueryService({ engine: () => engine, tempRoot });

    try {
      const result = await service.query([dataset()], "SELECT name FROM people", []);
      expect(result.columns).toEqual([{ name: "name", type: "VARCHAR" }]);
      expect(result.plan.engine).toBe("fake");
      expect(result.plan.strategy).toBe("staged-scan");
      expect(result.plan.datasets[0]).toMatchObject({
        name: "people",
        source: "local",
        path: "people.csv",
        format: "csv",
        strategy: "staged-scan",
        stagedRecords: 3,
      });
      expect(result.plan.notes.length).toBeGreaterThan(0);

      expect(await collect(result.rows)).toEqual([{ name: "Ada" }, { name: "Grace" }]);
      expect(engine.queries).toEqual([{ sql: "SELECT name FROM people", params: [] }]);
      expect(engine.registered[0]).toMatchObject({ name: "people", format: "csv" });
      expect(engine.dropped).toEqual(["people"]);
      expect(engine.result?.closed).toBe(true);
      expect(await readdir(tempRoot)).toEqual([]);
    } finally {
      await service.close();
    }

    expect(engine.closeCount).toBe(1);
  });

  it("explains a query with engine metadata and cleans up", async () => {
    const engine = new FakeEngine({ plan: "TABLE_SCAN people" });
    const service = createQueryService({ engine: () => engine, tempRoot });

    try {
      const explained = await service.explain(
        [dataset()],
        "SELECT * FROM people WHERE id = ?",
        [1],
      );

      expect(explained.enginePlan).toBe("TABLE_SCAN people");
      expect(explained.plan.parameterCount).toBe(1);
      expect(explained.plan.datasets[0]?.stagedBytes).toBeGreaterThan(0);
      expect(engine.explains).toEqual([{ sql: "SELECT * FROM people WHERE id = ?", params: [1] }]);
      expect(engine.dropped).toEqual(["people"]);
      expect(await readdir(tempRoot)).toEqual([]);
    } finally {
      await service.close();
    }
  });

  it("enforces the result-row limit and closes the engine result", async () => {
    const engine = new FakeEngine({ rows: [{ n: 1 }, { n: 2 }, { n: 3 }] });
    const service = createQueryService({ engine: () => engine, tempRoot });

    try {
      const result = await service.query([dataset()], "SELECT n FROM people", [], {
        maxResultRows: 2,
      });
      await expect(collect(result.rows)).rejects.toMatchObject({
        code: "RAKE_LIMIT_EXCEEDED",
      });
      expect(engine.result?.closed).toBe(true);
      expect(engine.dropped).toEqual(["people"]);
      expect(await readdir(tempRoot)).toEqual([]);
    } finally {
      await service.close();
    }
  });

  it("aborts mid-stream and cleans up", async () => {
    const engine = new FakeEngine({
      rows: [{ n: 1 }, { n: 2 }],
      hangAfterFirstRow: true,
    });
    const service = createQueryService({ engine: () => engine, tempRoot });
    const controller = new AbortController();

    try {
      const result = await service.query([dataset()], "SELECT n FROM people", [], {
        signal: controller.signal,
      });
      const iterator = result.rows[Symbol.asyncIterator]();
      await expect(iterator.next()).resolves.toEqual({ value: { n: 1 }, done: false });

      const pending = iterator.next();
      controller.abort();
      await expect(pending).rejects.toMatchObject({ code: "RAKE_ABORTED" });
      expect(engine.abortCount).toBeGreaterThan(0);
      expect(engine.result?.aborted).toBe(true);
      expect(await readdir(tempRoot)).toEqual([]);
    } finally {
      await service.close();
    }
  });

  it("cleans up when the consumer breaks early", async () => {
    const engine = new FakeEngine({ rows: [{ n: 1 }, { n: 2 }, { n: 3 }] });
    const service = createQueryService({ engine: () => engine, tempRoot });

    try {
      const result = await service.query([dataset()], "SELECT n FROM people");
      const seen: unknown[] = [];
      for await (const row of result.rows) {
        seen.push(row);
        break;
      }
      expect(seen).toEqual([{ n: 1 }]);
      expect(engine.result?.closed).toBe(true);
      expect(engine.dropped).toEqual(["people"]);
      expect(await readdir(tempRoot)).toEqual([]);
    } finally {
      await service.close();
    }
  });

  it("serializes queries that would otherwise share one connection", async () => {
    const engine = new FakeEngine({ rows: [{ n: 1 }] });
    const service = createQueryService({ engine: () => engine, tempRoot });

    try {
      const first = await service.query([dataset()], "SELECT 1");
      const secondPromise = service.query([dataset()], "SELECT 2");
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(engine.queries).toHaveLength(1);

      await first.close();
      const second = await secondPromise;
      expect(engine.queries).toHaveLength(2);
      await second.close();
    } finally {
      await service.close();
    }
  });

  it("rejects invalid datasets, SQL, parameters, and options", async () => {
    const engine = new FakeEngine();
    const service = createQueryService({ engine: () => engine, tempRoot });

    try {
      await expect(service.query([], "SELECT 1")).rejects.toMatchObject({
        code: "RAKE_QUERY_INVALID",
      });
      await expect(service.query([dataset(), dataset()], "SELECT 1")).rejects.toMatchObject({
        code: "RAKE_QUERY_INVALID",
      });
      await expect(
        service.query([{ ...dataset(), name: "not a table" }], "SELECT 1"),
      ).rejects.toMatchObject({ code: "RAKE_QUERY_INVALID" });
      await expect(service.query([dataset()], "   ")).rejects.toMatchObject({
        code: "RAKE_QUERY_INVALID",
      });
      await expect(service.query([dataset()], "SELECT ?", [Number.NaN])).rejects.toMatchObject({
        code: "RAKE_QUERY_INVALID",
      });
      await expect(service.query([dataset()], "SELECT ?", [{} as never])).rejects.toMatchObject({
        code: "RAKE_QUERY_INVALID",
      });
      await expect(
        service.query([dataset()], "SELECT 1", [], { maxResultRows: 0 }),
      ).rejects.toMatchObject({ code: "RAKE_QUERY_INVALID" });
      await expect(
        service.query([dataset()], "SELECT 1", [], { signal: {} as AbortSignal }),
      ).rejects.toMatchObject({ code: "RAKE_QUERY_INVALID" });
      await expect(
        service.query([{ ...dataset(), csv: { unknown: true } as never }], "SELECT 1"),
      ).rejects.toMatchObject({ code: "RAKE_QUERY_INVALID" });
      await expect(
        service.query([{ ...dataset(), csv: null as never }], "SELECT 1"),
      ).rejects.toMatchObject({ code: "RAKE_QUERY_INVALID" });
      await expect(
        service.query(
          [
            {
              ...dataset(),
              path: "people.json",
              format: "json",
              json: { format: "array", unknown: true } as never,
            },
          ],
          "SELECT 1",
        ),
      ).rejects.toMatchObject({ code: "RAKE_QUERY_INVALID" });
      await expect(
        service.query(
          [
            {
              ...dataset(),
              path: "people.json",
              format: "json",
              json: { format: 42 } as never,
            },
          ],
          "SELECT 1",
        ),
      ).rejects.toMatchObject({ code: "RAKE_QUERY_INVALID" });
      expect(engine.queries).toHaveLength(0);
      expect(await readdir(tempRoot)).toEqual([]);
    } finally {
      await service.close();
    }
  });

  it("maps engine creation failures", async () => {
    const failing = createQueryService({
      engine: () => {
        throw new Error("engine boom");
      },
      tempRoot,
    });
    await expect(failing.query([dataset()], "SELECT 1")).rejects.toMatchObject({
      code: "RAKE_QUERY_FAILED",
    });
    await failing.close();

    const typed = createQueryService({
      engine: () => {
        throw new RakeError("RAKE_QUERY_INVALID", "unsupported");
      },
      tempRoot,
    });
    await expect(typed.query([dataset()], "SELECT 1")).rejects.toMatchObject({
      code: "RAKE_QUERY_INVALID",
    });
    await typed.close();
    expect(await readdir(tempRoot)).toEqual([]);
  });

  it("adds a bounded safe detail when an engine fails", async () => {
    const raw = new Error(
      [
        "Engine failed reading C:/outside/secret.csv password=hunter2",
        "    at inner (C:/app/engine.js:1:1)",
      ].join("\n"),
    );
    const engine = new FakeEngine({ failQuery: raw });
    const service = createQueryService({ engine: () => engine, tempRoot });

    try {
      const error = await service.query([dataset()], "SELECT 1").then(
        () => {
          throw new Error("Expected the query to fail");
        },
        (reason: unknown) => reason,
      );
      expect(error).toMatchObject({
        code: "RAKE_QUERY_FAILED",
        message: "Query failed",
        context: { detail: expect.stringContaining("Engine failed reading") },
      });
      const detail = (error as RakeError).context.detail;
      expect(typeof detail).toBe("string");
      expect(String(detail)).not.toContain("C:/outside");
      expect(String(detail)).not.toContain("hunter2");
      expect(String(detail)).not.toContain("engine.js");
      expect(String(detail)).not.toContain("\n");
      expect(JSON.stringify(error)).not.toContain("hunter2");
    } finally {
      await service.close();
    }
  });

  it("removes staged files when table registration fails", async () => {
    const engine = new FakeEngine({
      failRegister: new RakeError("RAKE_QUERY_FAILED", "register failed"),
    });
    const service = createQueryService({ engine: () => engine, tempRoot });

    try {
      await expect(service.query([dataset()], "SELECT 1")).rejects.toMatchObject({
        code: "RAKE_QUERY_FAILED",
      });
      expect(await readdir(tempRoot)).toEqual([]);
    } finally {
      await service.close();
    }
  });

  it("rejects work after close and closes the engine once", async () => {
    const engine = new FakeEngine();
    const service = createQueryService({ engine: () => engine, tempRoot });

    await service.query([dataset()], "SELECT 1");
    await service.close();
    await service.close();

    await expect(service.query([dataset()], "SELECT 1")).rejects.toMatchObject({
      code: "RAKE_RUNTIME_CLOSED",
    });
    expect(engine.closeCount).toBe(1);
  });

  it("aborts an in-flight query on close", async () => {
    const engine = new FakeEngine({
      rows: [{ n: 1 }, { n: 2 }],
      hangAfterFirstRow: true,
    });
    const service = createQueryService({ engine: () => engine, tempRoot });

    const result = await service.query([dataset()], "SELECT n FROM people");
    const iterator = result.rows[Symbol.asyncIterator]();
    await expect(iterator.next()).resolves.toEqual({ value: { n: 1 }, done: false });

    const pending = iterator.next();
    await service.close();
    await expect(pending).rejects.toMatchObject({ code: "RAKE_ABORTED" });
    expect(await readdir(tempRoot)).toEqual([]);
  });
});
