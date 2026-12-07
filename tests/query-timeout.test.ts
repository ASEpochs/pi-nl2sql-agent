import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { ReadonlySqliteDatabase } from "../src/database/readonly-sqlite.js";

function withFixture(operation: (path: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), "pi-nl2sql-query-timeout-"));
  const path = join(root, "fixture.sqlite");
  const writable = new DatabaseSync(path);
  writable.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT, bytes BLOB); INSERT INTO items VALUES (1, 'first', X'0102'), (2, 'second', NULL);");
  writable.close();
  try {
    operation(path);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("query worker preserves bounded results and EXPLAIN validation", () => {
  withFixture((path) => {
    const database = new ReadonlySqliteDatabase(path, { maxRows: 1 });
    assert.deepEqual(database.validateSql("SELECT label FROM items;"), { valid: true, statementType: "select" });
    const invalid = database.validateSql("SELECT missing_column FROM items");
    assert.equal(invalid.valid, false);
    assert.match(invalid.error ?? "", /no such column/);
    const result = database.executeSql("SELECT id, label, bytes FROM items ORDER BY id");
    assert.deepEqual(result.columns, ["id", "label", "bytes"]);
    assert.deepEqual(result.rows, [{ id: "1", label: "first", bytes: "<blob:2 bytes>" }]);
    assert.equal(result.rowCount, 1);
    assert.equal(result.truncated, true);
    assert.ok(Number.isInteger(result.elapsedMs) && result.elapsedMs >= 0);
    assert.deepEqual(database.executeSql("SELECT label FROM items WHERE 0").rows, []);
  });
});

test("CPU-bound recursive SQL is killed before its first row", { timeout: 10_000 }, () => {
  withFixture((path) => {
    const database = new ReadonlySqliteDatabase(path, { queryTimeoutMs: 200 });
    // UNION ALL keeps a one-row recursive queue; COUNT cannot return a row.
    // This exercises CPU cancellation without building an unbounded result.
    const sql = "WITH RECURSIVE endless(n) AS (SELECT 1 UNION ALL SELECT n FROM endless) SELECT COUNT(*) AS total FROM endless";
    const startedAt = performance.now();
    assert.throws(() => database.executeSql(sql), /Query exceeded the 200 ms execution budget/);
    assert.ok(performance.now() - startedAt < 5_000, "CPU-bound query was not terminated promptly");
    const recovered = new ReadonlySqliteDatabase(path).executeSql("SELECT label FROM items WHERE id = 2");
    assert.deepEqual(recovered.rows, [{ label: "second" }]);
  });
});

test("subprocess execution preserves read-only and single-statement protections", () => {
  withFixture((path) => {
    const database = new ReadonlySqliteDatabase(path);
    assert.equal(database.validateSql("DELETE FROM items").valid, false);
    assert.throws(() => database.executeSql("DROP TABLE items"), /Only SELECT/);
    assert.throws(() => database.executeSql("SELECT label FROM items; DELETE FROM items"), /Only one SELECT/);
    assert.deepEqual(database.executeSql("SELECT COUNT(*) AS total FROM items").rows, [{ total: "2" }]);
  });
});

test("a single large field cannot exceed the worker stdout budget", () => {
  withFixture((path) => {
    const database = new ReadonlySqliteDatabase(path);
    assert.throws(
      () => database.executeSql("SELECT printf('%.*c', 5000000, 'x') AS large_value"),
      /Query result exceeded the 4194304 byte worker output budget/,
    );
  });
});

test("tool feedback remains valid bounded JSON and marks removed rows explicitly", () => {
  withFixture((path) => {
    const database = new ReadonlySqliteDatabase(path, { maxToolChars: 200 });
    const encoded = database.formatForTool({ columns: ["label"], rows: [{ label: "x".repeat(1000) }], rowCount: 1, truncated: false });
    assert.ok(encoded.length <= 200);
    const result = JSON.parse(encoded);
    assert.deepEqual(result.columns, ["label"]);
    assert.deepEqual(result.rows, []);
    assert.equal(result.truncated, true);
    assert.equal(result.outputTruncated, true);
    const other = database.formatForTool({ values: ['"'.repeat(1000)] });
    assert.ok(other.length <= 200);
    assert.equal(JSON.parse(other).truncated, true);
    assert.deepEqual(database.getSampleValues("items", "label", 1), ["first"]);
  });
});
