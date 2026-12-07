import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

/** Runs only validated tool SQL; the parent owns the hard process deadline. */
function run(request) {
  const database = new DatabaseSync(request.databasePath, {
    readOnly: true,
    allowExtension: false,
    timeout: request.queryTimeoutMs,
    readBigInts: true,
  });
  try {
    if (request.operation === "validate") {
      database.prepare(`EXPLAIN QUERY PLAN ${request.sql}`).all();
      return null;
    }
    if (request.operation !== "execute" || !Number.isInteger(request.maxRows) || request.maxRows < 1) {
      throw new Error("Invalid SQLite query worker request.");
    }
    const startedAt = performance.now();
    const statement = database.prepare(request.sql);
    const columns = statement.columns().map((column) => column.name);
    const sampledRows = [];
    for (const row of statement.iterate()) {
      sampledRows.push(row);
      if (sampledRows.length > request.maxRows) break;
    }
    return {
      columns,
      rows: sampledRows.slice(0, request.maxRows).map(normaliseRow),
      rowCount: Math.min(sampledRows.length, request.maxRows),
      truncated: sampledRows.length > request.maxRows,
      elapsedMs: Math.round(performance.now() - startedAt),
    };
  } finally {
    database.close();
  }
}

function normaliseRow(row) {
  return Object.fromEntries(Object.entries(row).map(([key, value]) => [key, normaliseValue(value)]));
}

function normaliseValue(value) {
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Uint8Array) return `<blob:${value.byteLength} bytes>`;
  return value;
}

try {
  const request = JSON.parse(readFileSync(0, "utf8"));
  process.stdout.write(JSON.stringify({ ok: true, value: run(request) }));
} catch (error) {
  process.stdout.write(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }));
}
