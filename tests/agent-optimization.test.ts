import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { DefaultResourceLoader, getAgentDir } from "@earendil-works/pi-coding-agent";
import { createNl2SqlTools } from "../extensions/nl2sql-tools.js";
import { buildProposedPrompt, selectSkillsForQuestion, SqlCandidateTracker } from "../src/agent/nl2sql-agent.js";
import { projectRoot, skillsDirectory } from "../src/config.js";
import { ReadonlySqliteDatabase } from "../src/database/readonly-sqlite.js";
import { retrieveSchema } from "../src/agent/schema-retrieval.js";
import { relevantSkillInstructions } from "../src/agent/skill-instructions.js";
import { collectValueGrounding } from "../src/agent/value-grounding.js";
import type { TableSchema } from "../src/database/readonly-sqlite.js";

test("schema retrieval preserves FK bridge tables and falls back on weak evidence", () => {
  const table = (name: string, column: string, target?: string): TableSchema => ({
    table: name, columns: [{ name: column, type: "TEXT", nullable: true, primaryKey: false }],
    foreignKeys: target ? [{ from: "id", table: target, to: "id" }] : [],
  });
  const tables = [table("student", "student_name", "enrollment"), table("enrollment", "id", "course"),
    table("course", "course_title"), table("unrelated", "misc"), table("other", "misc")];
  assert.deepEqual(retrieveSchema(tables, "Find student name and course title", "").map((item) => item.table),
    ["student", "enrollment", "course"]);
  assert.equal(retrieveSchema(tables, "List information", "").length, tables.length);
  const pluralTables = [table("products", "Description"), table("transactions", "ProductID"), table("one", "misc"), table("two", "misc"), table("three", "misc")];
  assert.ok(retrieveSchema(pluralTables, "List product descriptions", "").some((item) => item.table === "products"));
  const shortPlural = [table("sets", "name"), table("cards", "setCode"), table("set_translations", "translation")];
  assert.ok(retrieveSchema(shortPlural, "Find cards in the set called a given name", "").some((item) => item.table === "sets"));
});

test("skill routing retains schema linking and adds planning or verification only as needed", () => {
  const names = (question: string, evidence = "") => selectSkillsForQuestion({ question, evidence }).map((skill) => skill.name);
  assert.deepEqual(names("List employee names."), ["schema-linking"]);
  assert.deepEqual(names("What percentage of employees in each department earn above its average salary?"),
    ["schema-linking", "sql-planning", "sql-verification"]);
  assert.deepEqual(names("列出每个部门工资最高员工的姓名和占比。"), ["schema-linking", "sql-planning", "sql-verification"]);
  assert.deepEqual(names("Find employees hired between two dates."), ["schema-linking", "sql-verification"]);
});

test("retrieval retains explicit short and low-scoring fields plus their FK bridges", () => {
  const table = (name: string, fields: string[], foreignKeys: TableSchema["foreignKeys"] = []): TableSchema => ({
    table: name, columns: fields.map((name) => ({ name, type: "TEXT", nullable: true, primaryKey: name === "id" })), foreignKeys,
  });
  const tables = [table("products", ["id", "power"]), table("translations", ["product_id", "language"]),
    table("patients", ["id", "SEX"]), table("samples", ["patient_id", "UA", "SM"], [{ from: "patient_id", table: "patients", to: "id" }]),
    table("unrelated", ["id", "misc"])];
  const language = retrieveSchema(tables, "What percentage of products without power are French?", "language = 'French'; power IS NULL");
  assert.ok(language.some((table) => table.table === "translations"));
  assert.ok(language.some((table) => table.table === "products"));
  assert.ok(!language.some((table) => table.table === "unrelated"));
  const short = retrieveSchema(tables, "Ratio of male to female patients", "UA <= 8.0; SEX = 'M'");
  assert.deepEqual(short.map((table) => table.table), ["patients", "samples"]);
  const boundary = retrieveSchema(tables, "Find patients", "GUARD contains no laboratory identifier");
  assert.ok(!boundary.some((table) => table.table === "samples"), "UA must not match inside GUARD");
});

test("progressive skill loading keeps shared rules and includes only relevant conditional planning", () => {
  const body = "---\nname: fixture\n---\n## Core\nshared\n## Ratios\nratio-rule\n## Dates\ndate-rule\n## Negation\nabsence-rule\n## Repair\nrepair-rule";
  const percentage = relevantSkillInstructions(body, "What percentage of items have no translation?", "");
  assert.ok(percentage.includes("shared"));
  assert.ok(percentage.includes("ratio-rule"));
  assert.ok(percentage.includes("absence-rule"));
  assert.ok(!percentage.includes("date-rule"));
  assert.ok(!percentage.includes("repair-rule"));
  assert.ok(relevantSkillInstructions(body, "List items", "", true).includes("repair-rule"));
  const date = relevantSkillInstructions(body, "List items", "date = January 2020");
  assert.ok(date.includes("date-rule"));
  assert.ok(!date.includes("ratio-rule"));
});

test("categorical grounding samples only explicit short literals with bounded read-only queries", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-nl2sql-grounding-"));
  const path = join(root, "db.sqlite");
  const writable = new DatabaseSync(path);
  writable.exec("CREATE TABLE readings (id INTEGER PRIMARY KEY, marker TEXT, sex TEXT, category TEXT); INSERT INTO readings VALUES(1,'negative','M','alpha'),(2,'0','F','beta'),(3,'1','M','gamma');");
  writable.close();
  try {
    const database = new ReadonlySqliteDatabase(path);
    const schema = database.getSchema();
    const result = collectValueGrounding(database, schema, "marker IN ('-', '+-'); sex = 'M'; category = 'a'");
    assert.equal(result.length, 2);
    assert.equal(result[0]?.column, "marker");
    assert.deepEqual(result[0]?.values, ["negative", "0", "1"]);
    assert.ok(result.every((sample) => sample.values.length <= 5 && sample.durationMs >= 0));
    assert.deepEqual(collectValueGrounding(database, schema, "category = 'an arbitrary long name'; id = '123'"), []);
    assert.deepEqual(collectValueGrounding(database, [], "marker = '-'"), []);
    assert.equal(database.executeSql("SELECT COUNT(*) AS n FROM readings").rows[0]?.n, "3");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("proposed prompt reads selected Pi skills and includes the entire compact catalog", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-nl2sql-catalog-"));
  const databasePath = join(root, "db.sqlite");
  const writable = new DatabaseSync(databasePath);
  const columns = Array.from({ length: 600 }, (_, index) => `column_${index.toString().padStart(3, "0")} TEXT`);
  writable.exec(`CREATE TABLE parent (id INTEGER PRIMARY KEY);
    CREATE TABLE wide_table (id INTEGER PRIMARY KEY, parent_id INTEGER, ${columns.join(", ")},
      FOREIGN KEY (parent_id) REFERENCES parent(id));`);
  writable.close();
  try {
    const loader = new DefaultResourceLoader({ cwd: projectRoot, agentDir: getAgentDir(), additionalSkillPaths: [skillsDirectory], noContextFiles: true });
    await loader.reload();
    const prompt = buildProposedPrompt({ id: "catalog", dbId: "wide", question: "List the final column.", evidence: "", databasePath },
      new ReadonlySqliteDatabase(databasePath), loader.getSkills().skills);
    const catalogText = prompt.split("\n").find((line) => line.startsWith('"wide_table"'))!;
    assert.ok(catalogText.length > 6_000);
    assert.match(catalogText, /"column_599" TEXT/);
    assert.match(catalogText, /FK "parent_id" -> "parent"\."id"/);
    assert.match(catalogText, /"id" INTEGER PK/);
    assert.doesNotMatch(catalogText, /"type"|"nullable"|tool output truncated/);
    assert.match(prompt, /<skill name="schema-linking">/);
    assert.doesNotMatch(prompt, /<skill name="sql-planning">|<skill name="sql-verification">/);
    assert.throws(() => buildProposedPrompt({ id: "catalog", dbId: "wide", question: "List names.", evidence: "", databasePath },
      new ReadonlySqliteDatabase(databasePath), []), /Selected Pi skill schema-linking is unavailable/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("timeout fallback keeps real SQLite successes ahead of later invalid repairs", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-nl2sql-candidates-"));
  const databasePath = join(root, "db.sqlite");
  const writable = new DatabaseSync(databasePath);
  writable.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, note TEXT); INSERT INTO items VALUES (1, 'ok');");
  writable.close();
  try {
    const tools = createNl2SqlTools({ databasePath });
    const tracker = new SqlCandidateTracker();
    const runTool = async (name: string, sql: string) => {
      tracker.observeStart(name, { sql });
      const result = await tools.find((tool) => tool.name === name)!.execute("candidate", { sql }, undefined, undefined, undefined as never);
      tracker.observeEnd(name, { sql }, result, false);
    };
    await runTool("validate_sql", "SELECT id FROM items");
    assert.deepEqual(tracker.choose(null), { sql: "SELECT id FROM items", sqlSource: "verified_tool", sqlVerification: "validated" });
    await runTool("execute_sql", "SELECT id FROM items");
    await runTool("execute_sql", "SELECT missing_column FROM items");
    assert.deepEqual(tracker.choose(null), { sql: "SELECT id FROM items", sqlSource: "verified_tool", sqlVerification: "executed" });
    assert.deepEqual(tracker.choose("SELECT id FROM items;"), { sql: "SELECT id FROM items;", sqlSource: "final", sqlVerification: "executed" });
    assert.deepEqual(tracker.choose("SELECT note FROM items"), { sql: "SELECT note FROM items", sqlSource: "final", sqlVerification: "unverified" });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an interrupted candidate remains unverified but a known failed candidate is not returned", () => {
  const tracker = new SqlCandidateTracker();
  tracker.observeStart("execute_sql", { sql: "SELECT missing_column FROM items" });
  assert.deepEqual(tracker.choose(null), { sql: "SELECT missing_column FROM items", sqlSource: "candidate_tool", sqlVerification: "unverified" });
  tracker.observeEnd("execute_sql", { sql: "SELECT missing_column FROM items" },
    { content: [{ type: "text", text: '{"ok":false,"error":"no such column: missing_column"}' }], details: { ok: false } }, false);
  assert.deepEqual(tracker.choose(null), { sql: null });
  tracker.observeStart("execute_sql", { sql: "DELETE FROM items" });
  assert.deepEqual(tracker.choose(null), { sql: null });
});
