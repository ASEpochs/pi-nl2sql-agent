import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ReadonlySqliteDatabase } from "../src/database/readonly-sqlite.js";
import { buildBaselinePrompt, extractSql } from "../src/agent/nl2sql-agent.js";
import { createNl2SqlTools } from "../extensions/nl2sql-tools.js";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { withModelRequestTimeout } from "../src/agent/model-request-timeout.js";

test("model runtime enforces the request budget before another provider call", () => {
  let calls = 0;
  const provider = {
    streamSimple: (_model: unknown, _context: unknown, options?: { timeoutMs?: number; signal?: AbortSignal }) => {
      calls += 1;
      assert.equal(options?.timeoutMs, 1000);
      assert.ok(options?.signal);
      return undefined;
    },
  } as unknown as ModelRuntime;
  const limited = withModelRequestTimeout(provider, 1000, 1);
  limited.streamSimple(null as never, null as never, {});
  assert.throws(() => limited.streamSimple(null as never, null as never, {}), /budget of 1/);
  assert.equal(calls, 1);
});
import { evaluateBirdSql } from "../src/evaluation/bird.js";

test("readonly sqlite only executes bounded SELECT queries", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-nl2sql-test-"));
  const path = join(root, "db.sqlite");
  const writable = new DatabaseSync(path);
  writable.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, category TEXT); INSERT INTO items VALUES (1, 'a'), (2, 'b');");
  writable.close();
  try {
    const db = new ReadonlySqliteDatabase(path, { maxRows: 1 });
    assert.equal(db.validateSql("SELECT * FROM items").valid, true);
    assert.equal(db.validateSql("SELECT * FROM items;").valid, true);
    assert.equal(extractSql("```sql\nSELECT category FROM items;\n```"), "SELECT category FROM items;");
    assert.equal(db.validateSql("DROP TABLE items").valid, false);
    assert.throws(() => db.executeSql("SELECT * FROM items; DELETE FROM items"));
    assert.deepEqual(db.executeSql("SELECT category FROM items ORDER BY id").rows, [{ category: "a" }]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("baseline prompt includes schema columns beyond the tool output limit", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-nl2sql-baseline-"));
  const path = join(root, "db.sqlite");
  const writable = new DatabaseSync(path);
  const columns = Array.from({ length: 160 }, (_, index) => `column_${index.toString().padStart(3, "0")} TEXT`);
  writable.exec(`CREATE TABLE wide_table (id INTEGER PRIMARY KEY, ${columns.join(", ")})`);
  writable.close();
  try {
    const prompt = buildBaselinePrompt({
      id: "test",
      dbId: "wide",
      question: "Find the final column.",
      evidence: "",
      databasePath: path,
    }, new ReadonlySqliteDatabase(path));
    assert.ok(prompt.length > 6_000);
    assert.match(prompt, /column_159/);
    assert.doesNotMatch(prompt, /\[tool output truncated\]/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("SQL tools enforce the repair budget after failed queries", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-nl2sql-repairs-"));
  const path = join(root, "db.sqlite");
  const writable = new DatabaseSync(path);
  writable.exec("CREATE TABLE items (id INTEGER PRIMARY KEY)");
  writable.close();
  try {
    const tools = createNl2SqlTools({ databasePath: path, maxRepairRounds: 1 });
    const validate = tools.find((tool) => tool.name === "validate_sql")!;
    const invoke = (sql: string) => validate.execute("repair-test", { sql }, undefined, undefined, undefined as never);
    await invoke("SELECT absent_column FROM items");
    await invoke("SELECT another_absent_column FROM items");
    const blocked = await invoke("SELECT id FROM items");
    assert.match(JSON.stringify(blocked), /SQL repair budget of 1 was reached/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("SQL tools cache identical calls and keep an unscoped schema response compact", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-nl2sql-cache-"));
  const path = join(root, "db.sqlite");
  const writable = new DatabaseSync(path);
  writable.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, category TEXT, note TEXT); INSERT INTO items VALUES (1, 'a', 'x');");
  writable.close();
  try {
    const calls: string[] = [];
    const tools = createNl2SqlTools({ databasePath: path, maxToolCalls: 4, onToolCall: (name) => calls.push(name) });
    const schema = tools.find((tool) => tool.name === "get_schema")!;
    const first = await schema.execute("cache-test-1", {}, undefined, undefined, undefined as never);
    const second = await schema.execute("cache-test-2", {}, undefined, undefined, undefined as never);
    assert.equal((second.details as { cacheHit?: boolean }).cacheHit, true);
    assert.deepEqual(second.content, first.content);
    assert.deepEqual(calls, ["get_schema"]);
    const text = (first.content[0] as { text: string }).text;
    assert.match(text, /"items"|items/);
    assert.doesNotMatch(text, /"type"/);

    const validate = tools.find((tool) => tool.name === "validate_sql")!;
    await validate.execute("cache-test-3", { sql: "SELECT id FROM items" }, undefined, undefined, undefined as never);
    await validate.execute("cache-test-4", { sql: "SELECT id FROM items" }, undefined, undefined, undefined as never);
    assert.deepEqual(calls, ["get_schema", "validate_sql"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("BIRD EX compares result sets, ignoring duplicate rows and order", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-nl2sql-bird-ex-"));
  const databasePath = join(root, "db.sqlite");
  const writable = new DatabaseSync(databasePath);
  writable.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, category TEXT); INSERT INTO items VALUES (1, 'a'), (2, 'a'), (3, 'b');");
  writable.close();
  try {
    const compared = evaluateBirdSql({
      databasePath,
      predictedSql: "SELECT category FROM items ORDER BY id DESC",
      referenceSql: "SELECT DISTINCT category FROM items ORDER BY category",
    });
    assert.equal(compared.correct, true);
    assert.equal(compared.predicted?.rows.length, 3);
    assert.equal(compared.reference?.rows.length, 2);

    const emptyResults = evaluateBirdSql({
      databasePath,
      predictedSql: "SELECT category FROM items WHERE 0",
      referenceSql: "SELECT id, category FROM items WHERE 0",
    });
    assert.equal(emptyResults.correct, true);

    const capped = evaluateBirdSql({
      databasePath,
      predictedSql: "SELECT category FROM items",
      referenceSql: "SELECT DISTINCT category FROM items",
      maxRows: 2,
    });
    assert.equal(capped.correct, false);
    assert.match(capped.error ?? "", /local safety limit of 2 rows/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
