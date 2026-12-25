import type {
  EngineQueryResult,
  QueryColumn,
  QueryEngine,
  QueryParam,
  QueryRow,
  RegisteredTable,
} from "../src/index.js";
import { type InvokeOptions, type OperationInvoker, RakeError } from "@rake/connector-sdk";

/** An `OperationInvoker` that streams synthetic file contents in small chunks. */
export interface FakeSource extends OperationInvoker {
  readonly reads: string[];
}

export interface FakeSourceOptions {
  readonly chunkSize?: number;
  readonly onChunk?: (path: string, index: number) => void;
}

export function createFakeSource(
  files: Readonly<Record<string, string | Uint8Array>>,
  options: FakeSourceOptions = {},
): FakeSource {
  const reads: string[] = [];
  const chunkSize = options.chunkSize ?? 4;
  return {
    reads,
    async execute(): Promise<never> {
      throw new RakeError("RAKE_OPERATION_UNSUPPORTED", "execute is not implemented by the fake");
    },
    stream(operation: string, input: unknown, invokeOptions?: InvokeOptions) {
      if (operation !== "read") {
        throw new RakeError(
          "RAKE_OPERATION_UNSUPPORTED",
          `Fake source does not implement ${operation}`,
        );
      }
      const path = (input as { path?: unknown }).path;
      if (typeof path !== "string") {
        throw new RakeError("RAKE_INVALID_INPUT", "Fake source requires a path");
      }
      reads.push(path);
      const content = files[path];
      if (content === undefined) {
        throw new RakeError("RAKE_OPERATION_FAILED", `Fake source has no file ${path}`);
      }
      const bytes = typeof content === "string" ? new TextEncoder().encode(content) : content;

      return (async function* (): AsyncGenerator<Uint8Array, void, undefined> {
        for (
          let offset = 0, index = 0;
          offset < bytes.byteLength;
          offset += chunkSize, index += 1
        ) {
          if (invokeOptions?.signal?.aborted === true) {
            throw new RakeError("RAKE_ABORTED", "Fake read was aborted");
          }
          options.onChunk?.(path, index);
          await Promise.resolve();
          yield bytes.subarray(offset, offset + chunkSize);
        }
      })();
    },
  };
}

export interface FakeEngineResultOptions {
  readonly columns?: readonly QueryColumn[];
  readonly hangAfterFirstRow?: boolean;
}

/** A lazy result used to observe abort and cleanup behaviour. */
export class FakeEngineResult implements EngineQueryResult {
  readonly columns: readonly QueryColumn[];
  readonly rows: AsyncIterable<QueryRow>;
  aborted = false;
  closed = false;
  #rows: readonly QueryRow[];
  #abortReject: ((error: Error) => void) | undefined;

  constructor(rows: readonly QueryRow[], options: FakeEngineResultOptions = {}) {
    this.#rows = rows;
    this.columns =
      options.columns ??
      Object.keys(rows[0] ?? {}).map((name) => ({
        name,
        type: "VARCHAR",
      }));
    this.rows = this.#iterate(options.hangAfterFirstRow ?? false);
  }

  async *#iterate(hang: boolean): AsyncGenerator<QueryRow, void, undefined> {
    let count = 0;
    for (const row of this.#rows) {
      if (this.closed) {
        return;
      }
      yield row;
      count += 1;
      if (hang && count === 1) {
        await new Promise<void>((_resolve, reject) => {
          this.#abortReject = reject;
        });
      }
    }
  }

  abort(): void {
    this.aborted = true;
    this.#abortReject?.(new RakeError("RAKE_ABORTED", "Fake result was interrupted"));
  }

  async close(): Promise<void> {
    this.closed = true;
    this.#abortReject?.(new RakeError("RAKE_ABORTED", "Fake result was closed"));
  }
}

export interface FakeEngineOptions {
  readonly rows?: readonly QueryRow[];
  readonly columns?: readonly QueryColumn[];
  readonly plan?: string;
  readonly hangAfterFirstRow?: boolean;
  readonly failQuery?: Error;
  readonly failRegister?: Error;
}

/** A `QueryEngine` that records calls and returns configured rows. */
export class FakeEngine implements QueryEngine {
  readonly name = "fake";
  readonly registered: RegisteredTable[] = [];
  readonly dropped: string[] = [];
  readonly queries: { sql: string; params: readonly QueryParam[] }[] = [];
  readonly explains: { sql: string; params: readonly QueryParam[] }[] = [];
  abortCount = 0;
  closeCount = 0;
  result: FakeEngineResult | undefined;
  #options: FakeEngineOptions;

  constructor(options: FakeEngineOptions = {}) {
    this.#options = options;
  }

  async registerTable(table: RegisteredTable): Promise<void> {
    if (this.#options.failRegister !== undefined) {
      throw this.#options.failRegister;
    }
    this.registered.push(table);
  }

  async dropTable(name: string): Promise<void> {
    this.dropped.push(name);
  }

  async query(sql: string, params: readonly QueryParam[]): Promise<EngineQueryResult> {
    this.queries.push({ sql, params });
    if (this.#options.failQuery !== undefined) {
      throw this.#options.failQuery;
    }
    const result = new FakeEngineResult(this.#options.rows ?? [], {
      ...(this.#options.columns === undefined ? {} : { columns: this.#options.columns }),
      hangAfterFirstRow: this.#options.hangAfterFirstRow ?? false,
    });
    this.result = result;
    return result;
  }

  async explain(sql: string, params: readonly QueryParam[]): Promise<string> {
    this.explains.push({ sql, params });
    return this.#options.plan ?? "FAKE PLAN";
  }

  abort(): void {
    this.abortCount += 1;
    this.result?.abort();
  }

  async close(): Promise<void> {
    this.closeCount += 1;
  }
}

export async function collect(rows: AsyncIterable<QueryRow>): Promise<QueryRow[]> {
  const collected: QueryRow[] = [];
  for await (const row of rows) {
    collected.push(row);
  }
  return collected;
}
