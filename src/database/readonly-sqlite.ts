import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import type { Parser as ParserType } from "node-sql-parser";

const require = createRequire(import.meta.url);
const { Parser } = require("node-sql-parser") as { Parser: typeof ParserType };

export interface DatabaseLimits {
  readonly queryTimeoutMs: number;
  readonly maxRows: number;
  readonly maxToolChars: number;
  readonly maxSampleValues: number;
}

export const defaultDatabaseLimits: DatabaseLimits = {
  queryTimeoutMs: 5_000,
  maxRows: 50,
  maxToolChars: 6_000,
  maxSampleValues: 20,
};

export interface SchemaColumn {
  readonly name: string;
  readonly type: string;
  readonly nullable: boolean;
  readonly primaryKey: boolean;
}

export interface ForeignKey {
  readonly from: string;
  readonly table: string;
  readonly to: string;
}

export interface TableSchema {
  readonly table: string;
  readonly columns: readonly SchemaColumn[];
  readonly foreignKeys: readonly ForeignKey[];
}

/** Compact catalog returned by an unscoped schema request. */
export interface SchemaOverview {
  readonly table: string;
  readonly columns: readonly string[];
  readonly foreignKeys: readonly ForeignKey[];
}

export interface SqlValidation {
  readonly valid: boolean;
  readonly error?: string;
  readonly statementType?: string;
}

export interface QueryResult {
  readonly columns: readonly string[];
  readonly rows: readonly Record<string, unknown>[];
  readonly rowCount: number;
  readonly truncated: boolean;
  readonly elapsedMs: number;
}

const parser = new Parser();
const queryWorkerPath = fileURLToPath(new URL("./sqlite-query-worker.mjs", import.meta.url));
// Row counts alone cannot bound a single large SQLite text/blob value.
const maxWorkerOutputBytes = 4 * 1024 * 1024;

type WorkerResponse<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: string };

/**
 * Purpose-built SQLite reader for model tools. It accepts a single read-only
 * SELECT/CTE statement, uses a read-only connection, and bounds returned data.
 */
export class ReadonlySqliteDatabase {
  private readonly limits: DatabaseLimits;

  constructor(readonly path: string, limits: Partial<DatabaseLimits> = {}) {
    if (!existsSync(path)) throw new Error(`SQLite database was not found: ${path}`);
    this.limits = { ...defaultDatabaseLimits, ...limits };
  }

  listTables(): string[] {
    return this.withDatabase((database) => database
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all()
      .map((row) => String(row.name)));
  }

  getSchema(requestedTables?: readonly string[]): TableSchema[] {
    const available = this.listTables();
    const tables = requestedTables?.length
      ? requestedTables.filter((table) => available.includes(table))
      : available;
    if (requestedTables?.length && tables.length !== new Set(requestedTables).size) {
      const unknown = requestedTables.filter((table) => !available.includes(table));
      throw new Error(`Unknown SQLite table(s): ${[...new Set(unknown)].join(", ")}.`);
    }
    return this.withDatabase((database) => tables.map((table) => {
      const quoted = quoteIdentifier(table);
      const columns = database.prepare(`PRAGMA table_info(${quoted})`).all().map((row) => ({
        name: String(row.name),
        type: String(row.type || ""),
        nullable: Number(row.notnull) === 0,
        primaryKey: Number(row.pk) > 0,
      }));
      const foreignKeys = database.prepare(`PRAGMA foreign_key_list(${quoted})`).all().map((row) => ({
        from: String(row.from),
        table: String(row.table),
        to: String(row.to),
      }));
      return { table, columns, foreignKeys };
    }));
  }

  /**
   * Return a compact table/column/relationship directory. Detailed column
   * types and nullability are deliberately omitted until getSchema is called
   * for selected tables. This is the default model-facing schema response.
   */
  getSchemaOverview(): SchemaOverview[] {
    const available = this.listTables();
    return this.withDatabase((database) => available.map((table) => {
      const quoted = quoteIdentifier(table);
      const columns = database.prepare(`PRAGMA table_info(${quoted})`).all()
        .map((row) => String(row.name));
      const foreignKeys = database.prepare(`PRAGMA foreign_key_list(${quoted})`).all().map((row) => ({
        from: String(row.from),
        table: String(row.table),
        to: String(row.to),
      }));
      return { table, columns, foreignKeys };
    }));
  }

  getSampleValues(table: string, column: string, limit = this.limits.maxSampleValues): unknown[] {
    const validLimit = positiveInteger(limit, "limit", this.limits.maxSampleValues);
    const schema = this.getSchema([table])[0]!;
    if (!schema.columns.some((item) => item.name === column)) {
      throw new Error(`Unknown column ${column} on table ${table}.`);
    }
    const tableName = quoteIdentifier(table);
    const columnName = quoteIdentifier(column);
    return this.runQueryWorker<QueryResult>("execute",
      `SELECT DISTINCT ${columnName} AS value FROM ${tableName} WHERE ${columnName} IS NOT NULL LIMIT ${validLimit}`, validLimit)
      .rows.map((row) => row.value);
  }

  /** Return a small, bounded row sample for the Web schema browser.
   *
   * This intentionally validates the table against sqlite_master and quotes
   * the identifier before using the query worker. It never accepts arbitrary
   * SQL from the browser and therefore preserves the same read-only boundary
   * as the model-facing tools.
   */
  getSampleRows(table: string, limit = 10): QueryResult {
    const validLimit = positiveInteger(limit, "limit", 20);
    const schema = this.getSchema([table])[0];
    if (!schema) throw new Error(`Unknown SQLite table: ${table}.`);
    return this.runQueryWorker<QueryResult>("execute", `SELECT * FROM ${quoteIdentifier(table)} LIMIT ${validLimit}`, validLimit);
  }

  validateSql(sql: string): SqlValidation {
    try {
      const statementType = assertReadonlySelect(sql);
      this.runQueryWorker("validate", stripTrailingSemicolon(sql));
      return { valid: true, statementType };
    } catch (error) {
      return { valid: false, error: sanitiseSqliteError(error) };
    }
  }

  executeSql(sql: string, maxRows = this.limits.maxRows): QueryResult {
    assertReadonlySelect(sql);
    const limitedRows = positiveInteger(maxRows, "maxRows", this.limits.maxRows);
    return this.runQueryWorker<QueryResult>("execute", sql, limitedRows);
  }

  formatForTool(value: unknown): string {
    const encoded = JSON.stringify(value);
    if (encoded.length <= this.limits.maxToolChars) return encoded;
    // Keep query feedback parseable. Drop complete rows instead of cutting a
    // JSON token in half, and explicitly mark that these are partial results.
    const record = typeof value === "object" && value !== null ? value as Record<string, unknown> : undefined;
    if (record && Array.isArray(record.rows)) {
      const rows = [...record.rows];
      while (rows.length) {
        rows.pop();
        const bounded = JSON.stringify({ ...record, rows, rowCount: rows.length, truncated: true, outputTruncated: true });
        if (bounded.length <= this.limits.maxToolChars) return bounded;
      }
    }
    // Legacy schema/sample responses also stay valid JSON under the same cap.
    let low = 0;
    let high = encoded.length;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if (JSON.stringify({ truncated: true, preview: encoded.slice(0, middle) }).length <= this.limits.maxToolChars) low = middle;
      else high = middle - 1;
    }
    return JSON.stringify({ truncated: true, preview: encoded.slice(0, low) });
  }

  private runQueryWorker<T = null>(operation: "execute" | "validate", sql: string, maxRows?: number): T {
    let output: string;
    try {
      // A separate process can be killed even when SQLite is busy before it
      // produces its first row. A JS timer in this process cannot do that.
      output = execFileSync(process.execPath, [queryWorkerPath], {
        input: JSON.stringify({ operation, databasePath: this.path, sql, maxRows, queryTimeoutMs: this.limits.queryTimeoutMs }),
        encoding: "utf8",
        timeout: this.limits.queryTimeoutMs,
        killSignal: "SIGKILL",
        maxBuffer: maxWorkerOutputBytes,
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (error) {
      const code = typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;
      if (code === "ETIMEDOUT") {
        throw new Error(`Query exceeded the ${this.limits.queryTimeoutMs} ms execution budget.`);
      }
      if (code === "ENOBUFS") {
        throw new Error(`Query result exceeded the ${maxWorkerOutputBytes} byte worker output budget.`);
      }
      throw new Error(`SQLite query worker failed: ${sanitiseSqliteError(error)}`);
    }
    const response = JSON.parse(output) as WorkerResponse<T>;
    if (!response.ok) throw new Error(sanitiseSqliteError(response.error));
    return response.value;
  }

  private withDatabase<T>(operation: (database: DatabaseSync) => T): T {
    const database = new DatabaseSync(this.path, {
      readOnly: true,
      allowExtension: false,
      timeout: this.limits.queryTimeoutMs,
      readBigInts: true,
    });
    try {
      return operation(database);
    } finally {
      database.close();
    }
  }
}

export function assertReadonlySelect(sql: string): string {
  if (!sql.trim()) throw new Error("SQL is empty.");
  let ast: unknown;
  try {
    ast = parser.astify(stripTrailingSemicolon(sql), { database: "sqlite" });
  } catch (error) {
    throw new Error(`SQL parse error: ${sanitiseSqliteError(error)}`);
  }
  if (Array.isArray(ast) || !ast || typeof ast !== "object") {
    throw new Error("Only one SELECT or CTE SELECT statement is allowed.");
  }
  const type = (ast as { type?: unknown }).type;
  if (type !== "select") {
    throw new Error(`Only SELECT or CTE SELECT is allowed; received ${typeof type === "string" ? type.toUpperCase() : "unknown"}.`);
  }
  return type;
}

function quoteIdentifier(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}

function stripTrailingSemicolon(sql: string): string {
  return sql.trim().replace(/;\s*$/, "");
}

function positiveInteger(value: number, name: string, fallback: number): number {
  if (!Number.isInteger(value) || value <= 0) throw new Error(`${name} must be a positive integer.`);
  return Math.min(value, fallback);
}

export function sanitiseSqliteError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message
    .replace(/[A-Za-z]:\\[^\s:]+/g, "<database-path>")
    .replace(/\s+/g, " ")
    .slice(0, 500);
}
