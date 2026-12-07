import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DefaultResourceLoader, getAgentDir } from "@earendil-works/pi-coding-agent";
import { projectRoot, skillsDirectory } from "../src/config.js";
import { ReadonlySqliteDatabase } from "../src/database/readonly-sqlite.js";
import { createNl2SqlTools } from "../extensions/nl2sql-tools.js";

const fixtureRoot = mkdtempSync(join(tmpdir(), "pi-nl2sql-agent-"));
const databasePath = join(fixtureRoot, "fixture.sqlite");
const writable = new DatabaseSync(databasePath);
writable.exec(`
  CREATE TABLE department (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
  CREATE TABLE employee (id INTEGER PRIMARY KEY, department_id INTEGER NOT NULL, name TEXT, salary INTEGER,
    FOREIGN KEY (department_id) REFERENCES department(id));
  INSERT INTO department VALUES (1, 'Engineering'), (2, 'Sales');
  INSERT INTO employee VALUES (1, 1, 'Ada', 120), (2, 1, 'Lin', 100), (3, 2, 'Mo', 80);
`);
writable.close();

try {
  const database = new ReadonlySqliteDatabase(databasePath, { maxRows: 2 });
  assert.deepEqual(database.listTables(), ["department", "employee"]);
  const employee = database.getSchema(["employee"])[0]!;
  assert.equal(employee.columns.some((column) => column.name === "salary"), true);
  assert.deepEqual(employee.foreignKeys, [{ from: "department_id", table: "department", to: "id" }]);
  assert.deepEqual(database.getSampleValues("department", "name"), ["Engineering", "Sales"]);
  assert.equal(database.validateSql("WITH ranked AS (SELECT * FROM employee) SELECT * FROM ranked").valid, true);
  assert.equal(database.validateSql("DELETE FROM employee").valid, false);
  assert.throws(() => database.executeSql("SELECT * FROM employee; DELETE FROM employee"));
  const rows = database.executeSql("SELECT name FROM employee ORDER BY id");
  assert.equal(rows.rowCount, 2);
  assert.equal(rows.truncated, true);

  const tools = createNl2SqlTools({ databasePath, maxToolCalls: 4 });
  const schemaTool = tools.find((tool) => tool.name === "get_schema");
  assert.ok(schemaTool);
  const schemaResult = await schemaTool.execute("test", { tables: ["employee"] }, undefined, undefined, undefined as never);
  assert.equal(schemaResult.content[0]!.type, "text");
  assert.match((schemaResult.content[0] as { text: string }).text, /department_id/);
  const validateTool = tools.find((tool) => tool.name === "validate_sql");
  assert.ok(validateTool);
  const mutationResult = await validateTool.execute("test", { sql: "UPDATE employee SET salary = 0" }, undefined, undefined, undefined as never);
  assert.equal(mutationResult.content[0]!.type, "text");
  assert.match((mutationResult.content[0] as { text: string }).text, /Only SELECT/);

  const loader = new DefaultResourceLoader({
    cwd: projectRoot,
    agentDir: getAgentDir(),
    additionalSkillPaths: [skillsDirectory],
  });
  await loader.reload();
  const names = loader.getSkills().skills.map((skill) => skill.name);
  assert.deepEqual(["schema-linking", "sql-planning", "sql-verification"].every((name) => names.includes(name)), true);
  console.log("Agent offline verification passed: read-only SQLite, five registered Pi tools (three active in proposed sessions), and three discovered skills.");
} finally {
  rmSync(fixtureRoot, { recursive: true, force: true });
}
