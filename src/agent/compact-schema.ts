import type { TableSchema } from "../database/readonly-sqlite.js";

/** Lossless names, types, PK, NULL and FK metadata; no question-specific pruning. */
export function formatCompactSchema(tables: readonly TableSchema[]): string {
  const quote = (value: string) => `"${value.replace(/"/gu, '""')}"`;
  return tables.map((table) => {
    const columns = table.columns.map((column) => `${quote(column.name)} ${column.type || "ANY"}${column.primaryKey ? " PK" : ""}${!column.nullable ? " NOT NULL" : ""}`);
    const foreignKeys = table.foreignKeys.map((key) => `${quote(key.from)} -> ${quote(key.table)}.${key.to ? quote(key.to) : "(primary key)"}`);
    return `${quote(table.table)}(${columns.join(", ")})${foreignKeys.length ? `; FK ${foreignKeys.join(", ")}` : ""}`;
  }).join("\n");
}
