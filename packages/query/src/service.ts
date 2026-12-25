import { isRakeError, type Logger, RakeError, silentLogger } from "@rake/connector-sdk";
import { resolveDirectDatasets } from "./direct.js";
import { safeErrorDetail } from "./errors.js";
import { type StagingArea, stageDatasets } from "./staging.js";
import {
  DEFAULT_QUERY_LIMITS,
  type DatasetPlan,
  type DirectScanOptions,
  type EngineQueryResult,
  type QueryDataset,
  type QueryEngine,
  type QueryEngineFactory,
  type QueryExplain,
  type QueryOptions,
  type QueryParam,
  type QueryPlan,
  type QueryResult,
  type QueryRow,
  type QueryService,
  type QueryServiceOptions,
} from "./types.js";
import {
  assertDirectScanOptions,
  assertParams,
  assertQueryDatasets,
  assertQueryOptions,
  assertSql,
} from "./validation.js";

interface ResolvedLimits {
  readonly maxBytesPerDataset: number;
  readonly maxTotalStagedBytes: number;
  readonly maxStagingRecords: number;
  readonly maxResultRows: number;
}

/** Serializes execution because one engine connection handles one query at a time. */
class AsyncMutex {
  #tail: Promise<void> = Promise.resolve();

  async acquire(): Promise<() => void> {
    let releaseNext: () => void = () => {};
    const next = new Promise<void>((resolve) => {
      releaseNext = resolve;
    });
    const previous = this.#tail;
    this.#tail = previous.then(() => next);
    await previous;
    let released = false;
    return () => {
      if (!released) {
        released = true;
        releaseNext();
      }
    };
  }
}

const PLAN_NOTES: readonly string[] = [
  "Datasets are either streamed by their connector into a private temporary directory, read in place from an allowed local path, or scanned through a caller-supplied normalized scan descriptor. Rake does not parse SQL to derive projections or predicates.",
  "CSV and JSON types are inferred by the engine. See docs/architecture/QUERY-ENGINE.md for documented inference limits.",
  "SQL is executed as written; Rake does not rewrite or sandbox it. Only trusted SQL should be passed to this API.",
];

const MIXED_STRATEGY_NOTE =
  "This query used mixed dataset strategies: see each dataset's strategy for whether it was staged, read directly, or pushed down through a connector scan.";

const PUSHDOWN_NOTE =
  "Pushdown datasets were scanned by their connector using the caller-supplied descriptor and then staged as JSON Lines for local execution; joins, aggregates, and any remaining filters run in the local engine.";

function diagnosticPath(dataset: QueryDataset): string {
  if (dataset.path !== undefined) {
    return dataset.path;
  }
  const scan = dataset.scan;
  return scan === undefined ? dataset.name : `${scan.schema ?? "public"}.${scan.table}`;
}

function isAborted(signal: AbortSignal): boolean {
  return signal.aborted;
}

function abortedError(message: string, cause?: unknown): RakeError {
  return new RakeError("RAKE_ABORTED", message, cause === undefined ? {} : { cause });
}

function normalizeQueryError(error: unknown, signal: AbortSignal): RakeError {
  if (isRakeError(error)) {
    return error;
  }
  if (isAborted(signal)) {
    return abortedError("Query was aborted", error);
  }
  const message = error instanceof Error ? error.message : String(error);
  if (/interrupt/iu.test(message)) {
    return abortedError("Query was interrupted", error);
  }
  const detail = safeErrorDetail(error);
  return new RakeError("RAKE_QUERY_FAILED", "Query failed", {
    cause: error,
    ...(detail === undefined ? {} : { context: { detail } }),
  });
}

/**
 * A cleanup closure that can run repeatedly and always handles resources that
 * appeared since the previous call. Calls are serialized so an abort that lands
 * mid-setup cannot dispose a directory while another cleanup is still dropping
 * views.
 */
function createCleanup(state: {
  engine: QueryEngine | undefined;
  engineResult: EngineQueryResult | undefined;
  staging: StagingArea | undefined;
  registered: string[];
  release: () => void;
  onAbort: () => void;
  signal: AbortSignal;
  activeAborts: Set<() => void>;
  activeCleanups: Set<() => Promise<void>>;
  cleanupRef: { current: (() => Promise<void>) | undefined };
}): () => Promise<void> {
  let chain: Promise<void> = Promise.resolve();

  const run = async (): Promise<void> => {
    const failures: unknown[] = [];
    const result = state.engineResult;
    state.engineResult = undefined;
    const staging = state.staging;
    state.staging = undefined;
    const names = state.registered.splice(0);

    if (result !== undefined) {
      try {
        await result.close();
      } catch (error) {
        failures.push(error);
      }
    }
    for (const name of names) {
      if (state.engine === undefined) {
        break;
      }
      try {
        await state.engine.dropTable(name);
      } catch (error) {
        failures.push(error);
      }
    }
    if (staging !== undefined) {
      try {
        await staging.dispose();
      } catch (error) {
        failures.push(error);
      }
    }

    state.signal.removeEventListener("abort", state.onAbort);
    state.activeAborts.delete(state.onAbort);
    const ref = state.cleanupRef.current;
    if (ref !== undefined) {
      state.activeCleanups.delete(ref);
    }
    state.release();
    if (failures.length > 0) {
      throw failures[0];
    }
  };

  const cleanup = (): Promise<void> => {
    chain = chain.catch(() => undefined).then(run);
    return chain;
  };
  state.cleanupRef.current = cleanup;
  return cleanup;
}

class DefaultQueryService implements QueryService {
  readonly #engineFactory: QueryEngineFactory;
  readonly #limits: ResolvedLimits;
  readonly #tempRoot: string | undefined;
  readonly #directScan: DirectScanOptions | undefined;
  readonly #logger: Logger;
  readonly #mutex = new AsyncMutex();
  readonly #lifecycle = new AbortController();
  readonly #activeCleanups = new Set<() => Promise<void>>();
  readonly #activeAborts = new Set<() => void>();
  #engine: QueryEngine | undefined;
  #enginePromise: Promise<QueryEngine> | undefined;
  #closed = false;
  #closePromise: Promise<void> | undefined;

  constructor(options: QueryServiceOptions) {
    this.#engineFactory = options.engine;
    this.#tempRoot = options.tempRoot;
    if (options.directScan !== undefined) {
      assertDirectScanOptions(options.directScan);
    }
    this.#directScan = options.directScan;
    this.#logger = options.logger ?? silentLogger;
    this.#limits = {
      maxBytesPerDataset:
        options.limits?.maxBytesPerDataset ?? DEFAULT_QUERY_LIMITS.maxBytesPerDataset,
      maxTotalStagedBytes:
        options.limits?.maxTotalStagedBytes ?? DEFAULT_QUERY_LIMITS.maxTotalStagedBytes,
      maxStagingRecords:
        options.limits?.maxStagingRecords ?? DEFAULT_QUERY_LIMITS.maxStagingRecords,
      maxResultRows: options.limits?.maxResultRows ?? DEFAULT_QUERY_LIMITS.maxResultRows,
    };
  }

  get engine(): string {
    return this.#engine?.name ?? "uninitialized";
  }

  async query(
    datasets: readonly QueryDataset[],
    sql: string,
    params: readonly QueryParam[] = [],
    options: QueryOptions = {},
  ): Promise<QueryResult> {
    this.#assertOpen();
    assertQueryDatasets(datasets);
    assertSql(sql);
    assertParams(params);
    assertQueryOptions(options);

    const signal = this.#signalFor(options.signal);
    if (isAborted(signal)) {
      throw abortedError("Query was aborted before it started");
    }

    const release = await this.#mutex.acquire();
    if (this.#closed) {
      release();
      throw new RakeError("RAKE_RUNTIME_CLOSED", "Query service is closed");
    }

    const state: {
      engine: QueryEngine | undefined;
      engineResult: EngineQueryResult | undefined;
      staging: StagingArea | undefined;
      registered: string[];
      release: () => void;
      onAbort: () => void;
      signal: AbortSignal;
      activeAborts: Set<() => void>;
      activeCleanups: Set<() => Promise<void>>;
      cleanupRef: { current: (() => Promise<void>) | undefined };
    } = {
      engine: undefined,
      engineResult: undefined,
      staging: undefined,
      registered: [],
      release,
      onAbort: () => {
        state.engineResult?.abort();
        state.engine?.abort();
      },
      signal,
      activeAborts: this.#activeAborts,
      activeCleanups: this.#activeCleanups,
      cleanupRef: { current: undefined },
    };
    const cleanup = createCleanup(state);
    this.#activeCleanups.add(cleanup);

    try {
      const engine = await this.#ensureEngine();
      state.engine = engine;
      const entries = await this.#prepareDatasets(engine, state, datasets, signal, "Query");

      state.engineResult = await state.engine.query(sql, params);
      signal.addEventListener("abort", state.onAbort, { once: true });
      this.#activeAborts.add(state.onAbort);
      if (isAborted(signal)) {
        state.onAbort();
      }
      if (this.#closed) {
        throw abortedError("Query service closed while the query was starting");
      }

      const maxResultRows = options.maxResultRows ?? this.#limits.maxResultRows;
      const plan = this.#buildPlan(engine, entries, params, maxResultRows);
      return {
        columns: state.engineResult.columns,
        plan,
        rows: this.#iterate(state.engineResult.rows, maxResultRows, signal, cleanup),
        close: cleanup,
      };
    } catch (error) {
      await cleanup().catch(() => undefined);
      throw normalizeQueryError(error, signal);
    }
  }

  async explain(
    datasets: readonly QueryDataset[],
    sql: string,
    params: readonly QueryParam[] = [],
    options: QueryOptions = {},
  ): Promise<QueryExplain> {
    this.#assertOpen();
    assertQueryDatasets(datasets);
    assertSql(sql);
    assertParams(params);
    assertQueryOptions(options);

    const signal = this.#signalFor(options.signal);
    if (isAborted(signal)) {
      throw abortedError("Explain was aborted before it started");
    }

    const release = await this.#mutex.acquire();
    if (this.#closed) {
      release();
      throw new RakeError("RAKE_RUNTIME_CLOSED", "Query service is closed");
    }

    const state: {
      engine: QueryEngine | undefined;
      engineResult: EngineQueryResult | undefined;
      staging: StagingArea | undefined;
      registered: string[];
      release: () => void;
      onAbort: () => void;
      signal: AbortSignal;
      activeAborts: Set<() => void>;
      activeCleanups: Set<() => Promise<void>>;
      cleanupRef: { current: (() => Promise<void>) | undefined };
    } = {
      engine: undefined,
      engineResult: undefined,
      staging: undefined,
      registered: [],
      release,
      onAbort: () => {
        state.engine?.abort();
      },
      signal,
      activeAborts: this.#activeAborts,
      activeCleanups: this.#activeCleanups,
      cleanupRef: { current: undefined },
    };
    const cleanup = createCleanup(state);
    this.#activeCleanups.add(cleanup);
    signal.addEventListener("abort", state.onAbort, { once: true });
    this.#activeAborts.add(state.onAbort);

    try {
      const engine = await this.#ensureEngine();
      state.engine = engine;
      const entries = await this.#prepareDatasets(engine, state, datasets, signal, "Explain");

      const enginePlan = await engine.explain(sql, params);
      if (this.#closed || isAborted(signal)) {
        throw abortedError("Explain was aborted");
      }
      const maxResultRows = options.maxResultRows ?? this.#limits.maxResultRows;
      const plan = this.#buildPlan(engine, entries, params, maxResultRows);
      await cleanup();
      return { plan, enginePlan };
    } catch (error) {
      await cleanup().catch(() => undefined);
      throw normalizeQueryError(error, signal);
    }
  }

  async close(): Promise<void> {
    this.#closePromise ??= (async () => {
      this.#closed = true;
      this.#lifecycle.abort();
      for (const abort of [...this.#activeAborts]) {
        abort();
      }
      const cleanups = [...this.#activeCleanups];
      const results = await Promise.allSettled(cleanups.map((cleanup) => cleanup()));
      const engine = this.#engine;
      this.#engine = undefined;
      this.#enginePromise = undefined;
      if (engine !== undefined) {
        await engine.close();
      }
      const failed = results.find(
        (result): result is PromiseRejectedResult => result.status === "rejected",
      );
      if (failed !== undefined) {
        throw failed.reason;
      }
    })();
    return this.#closePromise;
  }

  #assertOpen(): void {
    if (this.#closed) {
      throw new RakeError("RAKE_RUNTIME_CLOSED", "Query service is closed");
    }
  }

  #signalFor(caller: AbortSignal | undefined): AbortSignal {
    if (caller === undefined) {
      return this.#lifecycle.signal;
    }
    return AbortSignal.any([caller, this.#lifecycle.signal]);
  }

  async #ensureEngine(): Promise<QueryEngine> {
    if (this.#engine !== undefined) {
      return this.#engine;
    }
    if (this.#enginePromise === undefined) {
      this.#enginePromise = Promise.resolve()
        .then(() => this.#engineFactory())
        .then((engine) => {
          if (this.#closed) {
            void engine.close().catch(() => undefined);
            throw new RakeError(
              "RAKE_RUNTIME_CLOSED",
              "Query service closed while the engine was starting",
            );
          }
          this.#engine = engine;
          return engine;
        })
        .catch((error: unknown) => {
          this.#enginePromise = undefined;
          throw error;
        });
    }
    return this.#enginePromise;
  }

  async #prepareDatasets(
    engine: QueryEngine,
    state: { staging: StagingArea | undefined; registered: string[] },
    datasets: readonly QueryDataset[],
    signal: AbortSignal,
    action: string,
  ): Promise<DatasetPlan[]> {
    const direct = await resolveDirectDatasets(
      datasets,
      this.#directScan,
      this.#limits.maxBytesPerDataset,
      signal,
    );
    const toStage = datasets.filter((dataset) => !direct.has(dataset.name));
    const staging =
      toStage.length === 0
        ? undefined
        : await stageDatasets(toStage, {
            ...(this.#tempRoot === undefined ? {} : { tempRoot: this.#tempRoot }),
            signal,
            maxBytesPerDataset: this.#limits.maxBytesPerDataset,
            maxTotalStagedBytes: this.#limits.maxTotalStagedBytes,
            maxStagingRecords: this.#limits.maxStagingRecords,
          });
    state.staging = staging;
    if (this.#closed || isAborted(signal)) {
      throw abortedError(`${action} was aborted during staging`);
    }

    const stagedByName = new Map(
      (staging?.staged ?? []).map((staged) => [staged.dataset.name, staged]),
    );
    const entries: DatasetPlan[] = [];
    for (const dataset of datasets) {
      const directEntry = direct.get(dataset.name);
      if (directEntry !== undefined) {
        await engine.registerTable({
          name: dataset.name,
          filePath: directEntry.filePath,
          format: dataset.format ?? "jsonl",
          ...(dataset.csv === undefined ? {} : { csv: dataset.csv }),
          ...(dataset.json === undefined ? {} : { json: dataset.json }),
        });
        state.registered.push(dataset.name);
        entries.push({
          name: dataset.name,
          source: dataset.sourceName ?? "unknown",
          path: diagnosticPath(dataset),
          format: dataset.format ?? "jsonl",
          strategy: "direct-scan",
          stagedBytes: 0,
          directBytes: directEntry.bytes,
          stagedRecords: undefined,
          file: directEntry.fileName,
        });
        continue;
      }

      const staged = stagedByName.get(dataset.name);
      if (staged === undefined) {
        throw new RakeError("RAKE_QUERY_FAILED", `Dataset "${dataset.name}" was not prepared`, {
          context: { dataset: dataset.name },
        });
      }
      await engine.registerTable({
        name: staged.dataset.name,
        filePath: staged.filePath,
        format: staged.format,
        ...(staged.dataset.scan === undefined && staged.dataset.csv !== undefined
          ? { csv: staged.dataset.csv }
          : {}),
        ...(staged.dataset.scan === undefined && staged.dataset.json !== undefined
          ? { json: staged.dataset.json }
          : {}),
      });
      state.registered.push(staged.dataset.name);
      entries.push({
        name: staged.dataset.name,
        source: staged.dataset.sourceName ?? "unknown",
        path: diagnosticPath(staged.dataset),
        format: staged.format,
        strategy: staged.dataset.scan === undefined ? "staged-scan" : "pushdown",
        stagedBytes: staged.bytes,
        stagedRecords: staged.records,
        file: staged.fileName,
      });
    }
    return entries;
  }

  #buildPlan(
    engine: QueryEngine,
    entries: readonly DatasetPlan[],
    params: readonly QueryParam[],
    maxResultRows: number,
  ): QueryPlan {
    const allDirect = entries.every((entry) => entry.strategy === "direct-scan");
    const allPushdown = entries.every((entry) => entry.strategy === "pushdown");
    const allStaged = entries.every((entry) => entry.strategy === "staged-scan");
    const notes = [...PLAN_NOTES];
    if (!allDirect && !allPushdown && !allStaged) {
      notes.push(MIXED_STRATEGY_NOTE);
    }
    if (entries.some((entry) => entry.strategy === "pushdown")) {
      notes.push(PUSHDOWN_NOTE);
    }
    return {
      engine: engine.name,
      strategy: allDirect ? "direct-scan" : allPushdown ? "pushdown" : "staged-scan",
      datasets: entries,
      parameterCount: params.length,
      limits: { maxResultRows },
      notes,
    };
  }

  async *#iterate(
    source: AsyncIterable<QueryRow>,
    maxRows: number,
    signal: AbortSignal,
    cleanup: () => Promise<void>,
  ): AsyncIterableIterator<QueryRow> {
    let count = 0;
    try {
      for await (const row of source) {
        if (isAborted(signal)) {
          throw abortedError("Query was aborted");
        }
        count += 1;
        if (count > maxRows) {
          throw new RakeError("RAKE_LIMIT_EXCEEDED", `Query returned more than ${maxRows} rows`, {
            context: { maxResultRows: maxRows },
          });
        }
        yield row;
      }
    } catch (error) {
      throw normalizeQueryError(error, signal);
    } finally {
      // A failing cleanup must not mask the original error, and early consumer
      // exit is not an error at all, so cleanup failures are logged here.
      await cleanup().catch((cleanupError: unknown) => {
        this.#logger.warn("Query cleanup failed", { error: String(cleanupError) });
      });
    }
  }
}

/** Creates an engine-agnostic query service. The engine is built on first use. */
export function createQueryService(options: QueryServiceOptions): QueryService {
  return new DefaultQueryService(options);
}
