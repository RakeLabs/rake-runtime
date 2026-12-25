import {
  type ConnectorContext,
  type ConnectorFactory,
  type ConnectorInstance,
  defineConnector,
  type HealthStatus,
  isRakeError,
  type OperationContext,
  RakeError,
} from "@rake/connector-sdk";
import { type PostgresConfig, postgresConfigValidator } from "./config.js";
import { postgresManifest } from "./manifest.js";
import {
  type ExecuteInputParsed,
  type ExecuteResult,
  executeInputSchema,
  MAX_SCHEMA_COLUMNS,
  MAX_SCHEMA_TABLES,
  parseInput,
  parseSchemaRow,
  type PostgresColumnSchema,
  type PostgresRelationKind,
  type PostgresRow,
  type PostgresSchemaResult,
  type QueryInputParsed,
  queryInputSchema,
  type SchemaInputParsed,
  schemaInputSchema,
  type SchemaQueryRow,
  type TransactionInputParsed,
  transactionInputSchema,
  type TransactionResult,
} from "./operations.js";
import {
  type PostgresConnectOptions,
  type PostgresTransport,
  type PostgresTransportFactory,
  pgTransportFactory,
} from "./transport.js";
import {
  buildScanQuery,
  MAX_SCAN_COLUMNS,
  parseScanColumnRow,
  type ScanInputParsed,
  SCAN_COLUMNS_SQL,
  scanInputSchema,
} from "./scan.js";

async function resolvePassword(
  config: PostgresConfig,
  context: ConnectorContext,
): Promise<string | undefined> {
  if (config.password !== undefined) {
    return config.password;
  }
  if (config.passwordSecret === undefined) {
    return undefined;
  }
  let value: unknown;
  try {
    value = await context.secrets.get(config.passwordSecret);
  } catch (error) {
    throw isRakeError(error)
      ? error
      : new RakeError("RAKE_CONFIG_INVALID", "Failed to resolve PostgreSQL password secret", {
          cause: error,
          context: { reference: config.passwordSecret },
        });
  }
  if (typeof value !== "string" || value.length === 0) {
    throw new RakeError(
      "RAKE_CONFIG_INVALID",
      "PostgreSQL password secret did not resolve to a non-empty string",
      { context: { reference: config.passwordSecret } },
    );
  }
  return value;
}

function unsupported(operation: string, streaming: boolean): RakeError {
  return new RakeError(
    "RAKE_OPERATION_UNSUPPORTED",
    `PostgreSQL connector does not support ${streaming ? "streaming " : ""}operation "${operation}"`,
    { context: { operation } },
  );
}

const SCHEMA_QUERY = `
SELECT n.nspname AS schema_name,
       c.relname AS table_name,
       c.relkind AS relation_kind,
       a.attname AS column_name,
       pg_catalog.format_type(a.atttypid, a.atttypmod) AS data_type,
       NOT a.attnotnull AS is_nullable,
       a.attnum AS ordinal_position,
       pg_catalog.pg_get_expr(d.adbin, d.adrelid) AS column_default
FROM pg_catalog.pg_class c
JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid = c.oid AND d.adnum = a.attnum
WHERE n.nspname = $1
  AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
  AND ($2::text IS NULL OR c.relname = $2)
ORDER BY c.relname, a.attnum
LIMIT $3
`;

interface MutablePostgresTable {
  readonly schema: string;
  readonly name: string;
  readonly kind: PostgresRelationKind;
  readonly columns: PostgresColumnSchema[];
}

function relationKind(kind: SchemaQueryRow["relation_kind"]): PostgresRelationKind {
  switch (kind) {
    case "r":
      return "table";
    case "p":
      return "partitioned table";
    case "v":
      return "view";
    case "m":
      return "materialized view";
    case "f":
      return "foreign table";
  }
}

class PostgresConnector implements ConnectorInstance {
  readonly manifest = postgresManifest;
  readonly #config: PostgresConfig;
  readonly #transportFactory: PostgresTransportFactory;
  #transport: PostgresTransport | undefined;

  constructor(config: PostgresConfig, transportFactory: PostgresTransportFactory) {
    this.#config = config;
    this.#transportFactory = transportFactory;
  }

  async connect(context: ConnectorContext): Promise<void> {
    if (this.#transport !== undefined) {
      return;
    }
    const config = this.#config;
    const password = await resolvePassword(config, context);
    const options: PostgresConnectOptions = {
      host: config.host,
      port: config.port,
      database: config.database,
      user: config.user,
      password,
      ssl: config.ssl,
      sslRejectUnauthorized: config.sslRejectUnauthorized,
      maxConnections: config.maxConnections,
      connectionTimeoutMs: config.connectionTimeoutMs,
      idleTimeoutMs: config.idleTimeoutMs,
      statementTimeoutMs: config.statementTimeoutMs,
      batchSize: config.batchSize,
      applicationName: config.applicationName,
    };

    const transport = this.#transportFactory(options);
    try {
      await transport.connect(context.signal);
    } catch (error) {
      await transport.close().catch(() => undefined);
      throw error;
    }
    this.#transport = transport;
    // Never log credentials. Host, database, and role are safe identifiers.
    context.logger.debug("PostgreSQL connector connected", {
      host: config.host,
      port: config.port,
      database: config.database,
      user: config.user,
      ssl: config.ssl,
    });
  }

  async execute(operation: string, input: unknown, context: OperationContext): Promise<unknown> {
    switch (operation) {
      case "execute":
        return this.#execute(parseInput(executeInputSchema, input, operation), context);
      case "transaction":
        return this.#transaction(parseInput(transactionInputSchema, input, operation), context);
      case "schema":
        return this.#schema(parseInput(schemaInputSchema, input, operation), context);
      default:
        throw unsupported(operation, false);
    }
  }

  stream(operation: string, input: unknown, context: OperationContext): AsyncIterable<unknown> {
    switch (operation) {
      case "query":
        return this.#query(parseInput(queryInputSchema, input, operation), context);
      case "scan":
        return this.#scan(parseInput(scanInputSchema, input, operation), context);
      default:
        throw unsupported(operation, true);
    }
  }

  async healthCheck(_context: ConnectorContext): Promise<HealthStatus> {
    const transport = this.#transport;
    if (transport === undefined) {
      return { status: "unhealthy", message: "PostgreSQL connector is not connected" };
    }
    try {
      await transport.healthCheck();
      return {
        status: "healthy",
        details: {
          host: this.#config.host,
          port: this.#config.port,
          database: this.#config.database,
        },
      };
    } catch (error) {
      return {
        status: "unhealthy",
        message: "PostgreSQL health check failed",
        details: {
          host: this.#config.host,
          port: this.#config.port,
          database: this.#config.database,
          ...(isRakeError(error) ? { code: error.code } : {}),
        },
      };
    }
  }

  async close(): Promise<void> {
    const transport = this.#transport;
    this.#transport = undefined;
    if (transport !== undefined) {
      await transport.close();
    }
  }

  #requireTransport(): PostgresTransport {
    if (this.#transport === undefined) {
      throw new RakeError("RAKE_CONNECTION_FAILED", "PostgreSQL connector is not connected");
    }
    return this.#transport;
  }

  async #execute(input: ExecuteInputParsed, context: OperationContext): Promise<ExecuteResult> {
    const transport = this.#requireTransport();
    const result = await transport.execute({
      text: input.sql,
      values: input.params,
      signal: context.signal,
    });
    if (result.rowCount > this.#config.maxExecuteRows) {
      throw new RakeError(
        "RAKE_LIMIT_EXCEEDED",
        `PostgreSQL execute returned more rows than maxExecuteRows (${String(this.#config.maxExecuteRows)})`,
        { context: { limit: this.#config.maxExecuteRows, rowCount: result.rowCount } },
      );
    }
    return result;
  }

  async #schema(
    input: SchemaInputParsed,
    context: OperationContext,
  ): Promise<PostgresSchemaResult> {
    const transport = this.#requireTransport();
    const tables = new Map<string, MutablePostgresTable>();
    let columns = 0;

    for await (const raw of transport.query({
      text: SCHEMA_QUERY,
      values: [input.schema, input.table ?? null, MAX_SCHEMA_COLUMNS + 1],
      signal: context.signal,
    })) {
      if (context.signal.aborted) {
        throw new RakeError("RAKE_ABORTED", "PostgreSQL schema introspection was aborted", {
          context: { operation: "schema" },
        });
      }
      columns += 1;
      if (columns > MAX_SCHEMA_COLUMNS) {
        throw new RakeError(
          "RAKE_LIMIT_EXCEEDED",
          `PostgreSQL schema introspection exceeded its column limit (${String(MAX_SCHEMA_COLUMNS)})`,
          { context: { limit: MAX_SCHEMA_COLUMNS } },
        );
      }

      const row = parseSchemaRow(raw);
      const key = `${row.schema_name}\u0000${row.table_name}`;
      let table = tables.get(key);
      if (table === undefined) {
        if (tables.size >= MAX_SCHEMA_TABLES) {
          throw new RakeError(
            "RAKE_LIMIT_EXCEEDED",
            `PostgreSQL schema introspection exceeded its relation limit (${String(MAX_SCHEMA_TABLES)})`,
            { context: { limit: MAX_SCHEMA_TABLES } },
          );
        }
        table = {
          schema: row.schema_name,
          name: row.table_name,
          kind: relationKind(row.relation_kind),
          columns: [],
        };
        tables.set(key, table);
      }
      table.columns.push({
        name: row.column_name,
        dataType: row.data_type,
        nullable: row.is_nullable,
        ordinalPosition: row.ordinal_position,
        default: row.column_default ?? undefined,
      });
    }

    return { schema: input.schema, tables: [...tables.values()] };
  }

  async #transaction(
    input: TransactionInputParsed,
    context: OperationContext,
  ): Promise<TransactionResult> {
    const transport = this.#requireTransport();
    return transport.transaction({
      statements: input.statements.map((statement) => ({
        text: statement.sql,
        values: statement.params,
      })),
      isolationLevel: input.isolationLevel,
      readOnly: input.readOnly,
      maxRowsPerStatement: this.#config.maxExecuteRows,
      signal: context.signal,
    });
  }

  async *#query(
    input: QueryInputParsed,
    context: OperationContext,
  ): AsyncGenerator<PostgresRow, void, undefined> {
    const transport = this.#requireTransport();
    const configured = this.#config.maxRows;
    if (input.maxRows !== undefined && input.maxRows > configured) {
      throw new RakeError(
        "RAKE_INVALID_INPUT",
        `query maxRows (${String(input.maxRows)}) exceeds the connector maxRows (${String(configured)})`,
        { context: { requested: input.maxRows, limit: configured } },
      );
    }
    const requested = input.maxRows ?? configured;
    const limit = Math.min(requested, context.limits.maxRecords ?? requested);

    let count = 0;
    for await (const row of transport.query({
      text: input.sql,
      values: input.params,
      signal: context.signal,
    })) {
      if (context.signal.aborted) {
        throw new RakeError("RAKE_ABORTED", "PostgreSQL query was aborted", {
          context: { operation: "query" },
        });
      }
      count += 1;
      if (count > limit) {
        throw new RakeError(
          "RAKE_LIMIT_EXCEEDED",
          `PostgreSQL query exceeded its row limit (${String(limit)})`,
          { context: { limit } },
        );
      }
      yield row;
    }
  }

  async *#scan(
    input: ScanInputParsed,
    context: OperationContext,
  ): AsyncGenerator<PostgresRow, void, undefined> {
    const transport = this.#requireTransport();
    const configured = this.#config.maxRows;
    if (input.maxRows !== undefined && input.maxRows > configured) {
      throw new RakeError(
        "RAKE_INVALID_INPUT",
        `scan maxRows (${String(input.maxRows)}) exceeds the connector maxRows (${String(configured)})`,
        { context: { requested: input.maxRows, limit: configured } },
      );
    }
    const requested = input.maxRows ?? configured;
    const limit = Math.min(requested, context.limits.maxRecords ?? requested);

    const columns: string[] = [];
    for await (const raw of transport.query({
      text: SCAN_COLUMNS_SQL,
      values: [input.schema, input.table, MAX_SCAN_COLUMNS + 1],
      signal: context.signal,
    })) {
      if (context.signal.aborted) {
        throw new RakeError("RAKE_ABORTED", "PostgreSQL scan was aborted", {
          context: { operation: "scan" },
        });
      }
      columns.push(parseScanColumnRow(raw));
      if (columns.length > MAX_SCAN_COLUMNS) {
        throw new RakeError(
          "RAKE_LIMIT_EXCEEDED",
          `PostgreSQL scan exceeded its column limit (${String(MAX_SCAN_COLUMNS)})`,
          { context: { limit: MAX_SCAN_COLUMNS } },
        );
      }
    }
    if (columns.length === 0) {
      throw new RakeError("RAKE_INVALID_INPUT", "Unknown PostgreSQL relation for scan", {
        context: { operation: "scan", schema: input.schema, table: input.table },
      });
    }

    const statement = buildScanQuery(input, columns, limit);
    // Local diagnostics only: no literal values, credentials, or connection data.
    context.logger.debug("PostgreSQL scan", {
      sql: statement.text,
      columnCount: (input.columns ?? columns).length,
      predicateCount: input.where?.length ?? 0,
      limit,
    });

    let count = 0;
    for await (const row of transport.query({
      text: statement.text,
      values: statement.values,
      signal: context.signal,
    })) {
      if (context.signal.aborted) {
        throw new RakeError("RAKE_ABORTED", "PostgreSQL scan was aborted", {
          context: { operation: "scan" },
        });
      }
      count += 1;
      if (count > limit) {
        throw new RakeError(
          "RAKE_LIMIT_EXCEEDED",
          `PostgreSQL scan exceeded its row limit (${String(limit)})`,
          { context: { limit } },
        );
      }
      yield row;
    }
  }
}

/**
 * Creates a PostgreSQL connector factory with an injectable transport. Tests use
 * this to exercise connector behaviour without a live server; production code
 * uses the default `postgresConnector`.
 */
export function createPostgresConnector(
  transportFactory: PostgresTransportFactory = pgTransportFactory,
): ConnectorFactory {
  return defineConnector<PostgresConfig>({
    id: postgresManifest.id,
    name: postgresManifest.name,
    version: postgresManifest.version,
    family: postgresManifest.family,
    capabilities: postgresManifest.capabilities,
    operations: postgresManifest.operations,
    configValidator: postgresConfigValidator,
    create: (config) => new PostgresConnector(config, transportFactory),
  });
}

/**
 * PostgreSQL connector factory.
 *
 * Operations: `query` (streamed), `execute`, and `transaction`. Parameter
 * values are always bound through the driver. Schema inspection, connection
 * pooling across sources beyond this connector, and cross-source SQL are not
 * advertised.
 */
export const postgresConnector: ConnectorFactory = createPostgresConnector();
