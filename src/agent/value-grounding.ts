import type { ReadonlySqliteDatabase, TableSchema } from "../database/readonly-sqlite.js";

export interface GroundingSample {
  readonly table: string;
  readonly column: string;
  readonly values: readonly unknown[];
  readonly durationMs: number;
  readonly error?: string;
}

/** Bounded local preparation, not a model tool call. No reference data is accepted.
 * Only evidence's short categorical literals are sampled: at most two columns,
 * five values each. Keep a separate audit trail instead of inflating tool counts. */
export function collectValueGrounding(database: ReadonlySqliteDatabase, tables: readonly TableSchema[], evidence: string): GroundingSample[] {
  const output: GroundingSample[] = [];
  for (const table of tables) for (const column of table.columns) {
    if (output.length >= 2) return output;
    const escaped = column.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+");
    const condition = evidence.match(new RegExp(`(?<![a-z0-9_])${escaped}(?![a-z0-9_])[\x22\x60]?\\s*(?:=|IN\\s*\\()\\s*([^;\\n]{1,100})`, "iu"))?.[1];
    const literal = condition?.match(/^'([^']*)'/u)?.[1];
    if (!literal || literal.length > 3 || /^[-+]?\d+(?:\.\d+)?$/u.test(literal)) continue;
    const started = performance.now();
    try {
      const values = database.getSampleValues(table.table, column.name, 5)
        .map((value) => typeof value === "string" ? value.slice(0, 64) : value);
      output.push({ table: table.table, column: column.name, values, durationMs: Math.round(performance.now() - started) });
    } catch {
      output.push({ table: table.table, column: column.name, values: [], durationMs: Math.round(performance.now() - started), error: "Bounded value sampling failed; do not infer missing values." });
    }
  }
  return output;
}
