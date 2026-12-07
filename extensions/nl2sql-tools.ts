import { Type } from "@earendil-works/pi-ai";
import { defineTool, type ExtensionAPI, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { ReadonlySqliteDatabase, sanitiseSqliteError, type DatabaseLimits } from "../src/database/readonly-sqlite.js";

export interface Nl2SqlToolsOptions {
  readonly databasePath: string;
  readonly maxToolCalls?: number;
  readonly maxRepairRounds?: number;
  /** Shared with local text-SQL repair so both paths use one session budget. */
  readonly repairBudget?: { used: number };
  readonly limits?: Partial<DatabaseLimits>;
  readonly onToolCall?: (toolName: string, args: unknown) => void;
}

/**
 * Tool calls are often repeated by a model while it is deciding whether it
 * has enough evidence. Keep a small per-session cache so an identical call
 * does not spend another tool/query budget or add another SQLite process.
 * Errors are cached as well: retrying the same invalid SQL cannot improve the
 * result until the SQL text changes.
 */
type ToolResult = {
  content: Array<{ type: "text"; text: string }>;
  details: { ok: boolean; error?: string; cacheHit?: boolean };
};

function stableKey(value: unknown): string {
  if (value === undefined) return "undefined";
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableKey).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${stableKey(record[key])}`).join(",")}}`;
}

export function createNl2SqlTools(options: Nl2SqlToolsOptions): ToolDefinition[] {
  const database = new ReadonlySqliteDatabase(options.databasePath, options.limits);
  const resultCache = new Map<string, ToolResult>();
  let toolCalls = 0;
  let failedSql: string | undefined;
  const repairBudget = options.repairBudget ?? { used: 0 };
  const guardSqlRepair = (sql: string): ReturnType<typeof errorResult> | undefined => {
    if (failedSql !== undefined && sql !== failedSql) {
      if (repairBudget.used >= (options.maxRepairRounds ?? 2)) {
        return errorResult(`SQL repair budget of ${options.maxRepairRounds ?? 2} was reached. Return your best final SQL without further SQL tool calls.`);
      }
      repairBudget.used += 1;
      failedSql = undefined;
    }
    return undefined;
  };
  const cached = (name: string, args: unknown): ToolResult | undefined => {
    const prior = resultCache.get(`${name}:${stableKey(args)}`);
    if (!prior) return undefined;
    // The original response is already in the Pi conversation. Repeating a
    // large schema/result would save database work but inflate the next
    // provider prompt. Keep small errors/validity feedback; refer to earlier
    // output for large successful responses.
    const text = prior.content[0].text;
    return {
      content: [{ type: "text", text: text.length <= 300 ? text : JSON.stringify({
        cacheHit: true, tool: name,
        message: "Identical arguments were already answered earlier in this session. Reuse that result; do not repeat this call. Return final SQL when sufficient evidence is available.",
      }) }],
      details: { ...prior.details, cacheHit: true },
    };
  };
  const remember = (name: string, args: unknown, value: ToolResult): ToolResult => {
    // Keep this bounded even if an adversarial model keeps inventing SQL.
    if (resultCache.size >= 32) resultCache.delete(resultCache.keys().next().value!);
    resultCache.set(`${name}:${stableKey(args)}`, value);
    return value;
  };
  const guard = (name: string, args: unknown): { ok: true } | { ok: false; result: ReturnType<typeof errorResult> } => {
    toolCalls += 1;
    if (toolCalls > (options.maxToolCalls ?? 8)) {
      return { ok: false, result: errorResult(`Tool-call budget of ${options.maxToolCalls ?? 8} was reached.`) };
    }
    options.onToolCall?.(name, args);
    return { ok: true };
  };

  return [
    defineTool({
      name: "submit_sql",
      label: "Submit final SQL",
      description: "Submit your final answer when its semantics are settled. Compiles one read-only SQLite SELECT/CTE. Success ends the task immediately without another model request. Failure returns the real SQLite error for repair. Use execute_sql first only if result feedback is necessary.",
      parameters: Type.Object({ sql: Type.String({ minLength: 1, maxLength: 12_000 }) }),
      execute: async (_id, params) => {
        const prior = cached("submit_sql", params);
        if (prior) return prior;
        const checked = guard("submit_sql", params);
        if (!checked.ok) return checked.result;
        const repairLimit = guardSqlRepair(params.sql);
        if (repairLimit) return remember("submit_sql", params, repairLimit);
        const validation = database.validateSql(params.sql);
        if (!validation.valid) {
          failedSql = params.sql;
          return remember("submit_sql", params, errorResult(validation.error ?? "SQLite compilation failed."));
        }
        return remember("submit_sql", params, {
          content: [{ type: "text", text: JSON.stringify({ valid: true, submitted: true }) }],
          details: { ok: true },
        });
      },
    }),
    defineTool({
      name: "get_schema",
      label: "Get SQLite schema",
      description: "Return requested SQLite table columns and foreign keys. Omit tables only when an initial compact schema overview is needed.",
      parameters: Type.Object({ tables: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { maxItems: 12 })) }),
      execute: async (_id, params) => {
        const prior = cached("get_schema", params);
        if (prior) return prior;
        const checked = guard("get_schema", params);
        if (!checked.ok) return checked.result;
        try {
          // An unscoped request is an inexpensive catalog. Detailed column
          // types and foreign keys are fetched only for explicitly selected
          // tables, which keeps the first tool response small.
          const value = params.tables?.length
            ? { tables: database.getSchema(params.tables) }
            : { tables: database.getSchemaOverview() };
          return remember("get_schema", params, result(database.formatForTool(value)));
        } catch (error) {
          return remember("get_schema", params, errorResult(sanitiseSqliteError(error)));
        }
      },
    }),
    defineTool({
      name: "get_sample_values",
      label: "Get sample values",
      description: "Return a bounded set of distinct non-null values from one known table column to disambiguate meanings or filters.",
      parameters: Type.Object({
        table: Type.String({ minLength: 1 }),
        column: Type.String({ minLength: 1 }),
        limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 20 })),
      }),
      execute: async (_id, params) => {
        const prior = cached("get_sample_values", params);
        if (prior) return prior;
        const checked = guard("get_sample_values", params);
        if (!checked.ok) return checked.result;
        try {
          const values = database.getSampleValues(params.table, params.column, params.limit);
          return remember("get_sample_values", params, result(database.formatForTool({ table: params.table, column: params.column, values })));
        } catch (error) {
          return remember("get_sample_values", params, errorResult(sanitiseSqliteError(error)));
        }
      },
    }),
    defineTool({
      name: "validate_sql",
      label: "Validate read-only SQL",
      description: "Parse a single SQLite SELECT/CTE query and compile it with EXPLAIN QUERY PLAN. Use this before finalizing uncertain SQL.",
      parameters: Type.Object({ sql: Type.String({ minLength: 1, maxLength: 12_000 }) }),
      execute: async (_id, params) => {
        const prior = cached("validate_sql", params);
        if (prior) return prior;
        const checked = guard("validate_sql", params);
        if (!checked.ok) return checked.result;
        const repairLimit = guardSqlRepair(params.sql);
        if (repairLimit) return remember("validate_sql", params, repairLimit);
        const validation = database.validateSql(params.sql);
        if (!validation.valid) failedSql = params.sql;
        return remember("validate_sql", params, result(database.formatForTool(validation)));
      },
    }),
    defineTool({
      name: "execute_sql",
      label: "Execute read-only SQL",
      description: "Execute one validated SQLite SELECT/CTE query using a read-only connection. Returns bounded rows for checking semantics.",
      parameters: Type.Object({
        sql: Type.String({ minLength: 1, maxLength: 12_000 }),
        maxRows: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })),
      }),
      execute: async (_id, params) => {
        const prior = cached("execute_sql", params);
        if (prior) return prior;
        const checked = guard("execute_sql", params);
        if (!checked.ok) return checked.result;
        const repairLimit = guardSqlRepair(params.sql);
        if (repairLimit) return remember("execute_sql", params, repairLimit);
        try {
          return remember("execute_sql", params, result(database.formatForTool(database.executeSql(params.sql, params.maxRows))));
        } catch (error) {
          failedSql = params.sql;
          return remember("execute_sql", params, errorResult(sanitiseSqliteError(error)));
        }
      },
    }),
  ];
}

function result(text: string) {
  return { content: [{ type: "text" as const, text }], details: { ok: true } };
}

function errorResult(message: string) {
  return { content: [{ type: "text" as const, text: JSON.stringify({ ok: false, error: message }) }], details: { ok: false, error: message } };
}

export function registerNl2SqlTools(pi: ExtensionAPI, options: Nl2SqlToolsOptions): void {
  for (const tool of createNl2SqlTools(options)) pi.registerTool(tool);
}

export default function nl2sqlToolsExtension(pi: ExtensionAPI): void {
  const databasePath = process.env.NL2SQL_DB_PATH;
  if (!databasePath) {
    throw new Error("NL2SQL_DB_PATH is required when loading extensions/nl2sql-tools.ts directly.");
  }
  registerNl2SqlTools(pi, { databasePath });
}
