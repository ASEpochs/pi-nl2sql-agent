import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentRun } from "../src/agent/nl2sql-agent.js";
import { activeSelectableModels, configuredModelId, projectRoot, resolveSelectableModelId } from "../src/config.js";
import { loadBirdMiniDev } from "../src/evaluation/bird.js";
import type { WebBirdCase } from "../web/server.js";

process.env.NL2SQL_WEB_NO_LISTEN = "1";
const { server, discoverDatabases, resolveWebQuery, evaluateStandardCase, publicRun, resolveWebPort, webFailure, agentFailure, sqlExecutionFailure, birdEvaluationFailure } = await import("../web/server.js");

let origin = "";
test.before(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Web server did not bind to a TCP port.");
    origin = `http://127.0.0.1:${address.port}`;
    resolve();
  }));
});

test.after(async () => {
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
});

test("web API lists and inspects local read-only BIRD databases", async () => {
  const databases = await (await fetch(`${origin}/api/databases`)).json() as { databases: Array<{ id: string }> };
  assert.ok(databases.databases.some((item) => item.id === "financial"));
  const schema = await (await fetch(`${origin}/api/databases/financial/schema`)).json() as { dbId: string; tables: Array<{ name: string }> };
  assert.equal(schema.dbId, "financial");
  assert.ok(schema.tables.some((table) => table.name === "account"));
  const sample = await (await fetch(`${origin}/api/databases/financial/sample?table=account&limit=1`)).json() as { rows: unknown[]; columns: string[] };
  assert.equal(sample.rows.length, 1);
  assert.ok(sample.columns.includes("account_id"));
});

test("deleting history removes only the selected run and remains deleted on reload", async () => {
  // Fail before contacting a provider, exercising the real history/SSE path offline.
  const names = ["AOKAPI_API_KEY", "SILICONFLOW_API_KEY"] as const;
  const saved = names.map((name) => process.env[name]);
  try {
    for (const name of names) delete process.env[name];
    const runIds: string[] = [];
    for (let index = 0; index < 2; index++) {
      const response = await fetch(`${origin}/api/query`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ dbId: "financial", question: "Count accounts", method: "baseline" }),
      });
      assert.equal(response.status, 200);
      const stream = await response.text();
      const starting = JSON.parse(stream.split("\n").find((line) => line.startsWith("data:") && line.includes('"state":"starting"'))!.slice(5));
      assert.ok(starting.historyId);
      runIds.push(starting.historyId);
    }
    assert.notEqual(runIds[0], runIds[1]);
    const before = await (await fetch(`${origin}/api/history`)).json();
    assert.ok(runIds.every((id) => before.history.some((item: { id: string }) => item.id === id)));
    const deletion = await fetch(`${origin}/api/history/${runIds[0]}`, { method: "DELETE" });
    assert.equal(deletion.status, 200);
    assert.deepEqual(await deletion.json(), { ok: true });
    const after = await (await fetch(`${origin}/api/history`)).json();
    assert.deepEqual(after.history, before.history.filter((item: { id: string }) => item.id !== runIds[0]));
    // Repeating deletion must not remove the next record, including after a server restart.
    assert.equal((await fetch(`${origin}/api/history/${runIds[0]}`, { method: "DELETE" })).status, 200);
    const reloaded = await (await fetch(`${origin}/api/history`)).json();
    assert.deepEqual(reloaded.history, after.history);
    const preflight = await fetch(`${origin}/api/history/${runIds[1]}`, { method: "OPTIONS" });
    assert.match(preflight.headers.get("access-control-allow-methods") || "", /DELETE/);
    await fetch(`${origin}/api/history/${runIds[1]}`, { method: "DELETE" });
  } finally {
    names.forEach((name, index) => {
      if (saved[index] === undefined) delete process.env[name];
      else process.env[name] = saved[index];
    });
  }
});

test("model catalog is safe, selectable, and rejects arbitrary browser values", async () => {
  const response = await fetch(`${origin}/api/models`);
  const body = await response.json() as { selectedModelId: string; models: Array<{ id: string; validation: string; tools: string }> };
  assert.equal(response.status, 200);
  assert.equal(body.selectedModelId, configuredModelId());
  assert.deepEqual(body.models.map((model) => model.id), activeSelectableModels().map((model) => model.id));
  assert.ok(body.models.every((model) => ["experimental", "tested"].includes(model.validation)));
  assert.ok(body.models.filter((model) => model.id !== "Qwen/Qwen3.5-27B" && model.id !== "Qwen/Qwen3.5-35B-A3B").every((model) => model.tools === "unverified"));
  assert.equal(resolveSelectableModelId("Qwen/Qwen3.5-27B"), "Qwen/Qwen3.5-27B");
  assert.throws(() => resolveSelectableModelId("evil/provider-model"), /Unknown model selection/);
  const invalid = await fetch(`${origin}/api/query`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ dbId: "financial", question: "Count accounts", method: "baseline", modelId: "unknown" }),
  });
  assert.equal(invalid.status, 400);
  const error = await invalid.json() as { category: string; error: string };
  assert.equal(error.category, "http");
  assert.match(error.error, /Unknown model selection/);
});

test("web API rejects unknown databases without exposing filesystem details", async () => {
  const response = await fetch(`${origin}/api/databases/does-not-exist/schema`);
  assert.equal(response.status, 404);
  const body = await response.json() as { error: string; category: string; failure: { category: string; stage: string; code: string; message: string } };
  assert.match(body.error, /Unknown database/);
  assert.doesNotMatch(body.error, /D:\\|Users\\|ASEpochs/);
  assert.deepEqual(body.failure, { category: "http", stage: "request", code: "HTTP_404", message: body.error });
  assert.equal(body.category, "http");
});

test("web HTTP failures are categorized and malformed input stays an HTTP error", async () => {
  const response = await fetch(`${origin}/api/query`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{" });
  assert.equal(response.status, 400);
  const body = await response.json() as { error: string; category: string; stage: string; code: string; failure: { category: string; code: string } };
  assert.equal(body.category, "http");
  assert.equal(body.stage, "request");
  assert.equal(body.code, "HTTP_400");
  assert.deepEqual(body.failure, { category: "http", stage: "request", code: "HTTP_400", message: body.error });
});

test("web API executes only read-only SQL through the bounded worker", async () => {
  const valid = await (await fetch(`${origin}/api/sql/execute`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ dbId: "financial", sql: "SELECT account_id FROM account LIMIT 1" }),
  })).json() as { ok: boolean; result?: { rows: unknown[] } };
  assert.equal(valid.ok, true);
  assert.equal(valid.result?.rows.length, 1);
  const invalidResponse = await fetch(`${origin}/api/sql/execute`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ dbId: "financial", sql: "DELETE FROM account" }),
  });
  assert.equal(invalidResponse.status, 400);
  const invalid = await invalidResponse.json() as { ok: boolean; error: string };
  assert.equal(invalid.ok, false);
  assert.match(invalid.error, /SELECT|read-only/i);
  const classified = await fetch(`${origin}/api/sql/execute`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ dbId: "financial", sql: "SELECT * FROM missing_table" }),
  });
  assert.equal(classified.status, 400);
  const failure = await classified.json() as { category: string; stage: string; code: string; failure: { category: string } };
  assert.equal(failure.category, "sql_execution");
  assert.equal(failure.stage, "sql_execution");
  assert.equal(failure.code, "SQL_EXECUTION_FAILED");
  assert.equal(failure.failure.category, "sql_execution");
});

test("web API exposes prompt-safe standard cases and binds case identity before a model call", async () => {
  const response = await fetch(`${origin}/api/cases`);
  const body = await response.json() as { cases: WebBirdCase[] };
  assert.equal(response.status, 200);
  assert.equal(body.cases.length, 10);
  const sample = body.cases.find((item) => item.id === "1088");
  assert.equal(sample?.dbId, "european-football-2");
  assert.equal(sample?.difficulty, "moderate");
  assert.deepEqual(Object.keys(sample!).sort(), ["id", "dbId", "difficulty", "question", "evidence", "demo"].sort());
  assert.doesNotMatch(JSON.stringify(body), /referenceSql|gold_sql|questionFile|datasetSource/);
  const resolved = resolveWebQuery({ caseId: "1088" });
  assert.equal(resolved.question, sample?.question);
  assert.equal(resolved.evidence, sample?.evidence);
  assert.equal(resolved.database.id, sample?.dbId);
  assert.throws(() => resolveWebQuery({ caseId: "1088", dbId: "financial" }), /does not match/);
  assert.throws(() => resolveWebQuery({ caseId: "1088", question: "Different question" }), /does not match/);
  assert.throws(() => resolveWebQuery({ caseId: "1088", evidence: "Changed evidence" }), /does not match/);
  const mismatch = await fetch(`${origin}/api/query`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ caseId: "1088", dbId: "financial", method: "baseline" }),
  });
  assert.equal(mismatch.status, 400);
  assert.match((await mismatch.json() as { error: string }).error, /does not match/);
  assert.equal(resolveWebQuery({ dbId: "financial", question: "Count accounts", evidence: "optional domain context" }).evidence, "optional domain context");
});

test("all Web demo identities, history metrics and schemas match the saved experiment and local data", async () => {
  const { cases } = await (await fetch(`${origin}/api/cases`)).json() as { cases: WebBirdCase[] };
  const dataset = loadBirdMiniDev();
  const batch = JSON.parse(readFileSync(join(projectRoot, "results/predictions", `${cases[0].demo.historical.source}.json`), "utf8")) as {
    protocol: { model: string; provider: string }; records: Array<AgentRun & { dbId: string; difficulty: string; question: string; evidence: string; executionCorrect: boolean }>;
  };
  assert.equal(new Set(cases.map((item) => item.id)).size, cases.length);
  assert.equal(cases.filter((item) => item.difficulty === "moderate").length, 6);
  assert.equal(cases.filter((item) => item.difficulty === "challenging").length, 4);
  for (const item of cases) {
    const original = dataset.cases.find((entry) => entry.id === item.id);
    assert.ok(original?.databasePath && existsSync(original.databasePath), `database exists for ${item.id}`);
    assert.equal(item.question, original.question);
    assert.equal(item.evidence, original.evidence);
    assert.equal(item.difficulty, original.difficulty);
    const input = resolveWebQuery({ caseId: item.id, dbId: item.dbId, question: item.question });
    assert.equal(input.database.path.toLowerCase(), original.databasePath.toLowerCase());
    const schemaResponse = await fetch(`${origin}/api/databases/${item.dbId}/schema`);
    assert.equal(schemaResponse.status, 200);
    const schema = await schemaResponse.json() as { dbId: string; tables: unknown[] };
    assert.equal(schema.dbId, item.dbId);
    assert.ok(schema.tables.length > 0);
    assert.equal(item.demo.historical.model, batch.protocol.model);
    assert.equal(item.demo.historical.provider, batch.protocol.provider);
    for (const method of ["baseline", "proposed"] as const) {
      const run = batch.records.find((record) => record.caseId === item.id && record.method === method)!;
      assert.equal(run.dbId, original.dbId);
      const metrics = item.demo.historical[method === "baseline" ? "baseline" : "agent"];
      assert.deepEqual(metrics, { ex: run.executionCorrect, totalTokens: run.usage.total, latencyMs: run.latencyMs, modelRequests: run.modelRequests, toolCalls: run.toolCalls.length });
    }
  }
  // The benchmark manifest remains a separate 16-question selection.
  assert.equal(JSON.parse(readFileSync(join(projectRoot, "benchmarks/bird/selected_cases.json"), "utf8")).cases.length, 16);
  assert.match(cases.find((item) => item.id === "218")!.demo.note, /语义|不作为/);
  assert.match(cases.find((item) => item.id === "228")!.demo.note, /四位小数/);
});

test("web standard-case EX uses the existing evaluator and returns no Gold data", async () => {
  const input = resolveWebQuery({ caseId: "1088" });
  const sql = "SELECT DISTINCT p.player_name FROM Player p JOIN Player_Attributes pa ON p.player_api_id = pa.player_api_id WHERE pa.volleys > 70 AND pa.dribbling > 70";
  const evaluation = await evaluateStandardCase(input, sql);
  assert.equal(evaluation?.caseId, "1088");
  assert.equal(evaluation?.ex, true);
  assert.equal(evaluation?.evaluator, "local-bird-ex");
  assert.doesNotMatch(JSON.stringify(evaluation), /referenceSql|reference|predicted|SELECT|rows/);
  assert.equal((await evaluateStandardCase(input, null))?.ex, false);
  assert.equal(await evaluateStandardCase(resolveWebQuery({ dbId: "financial", question: "Count accounts" }), sql), undefined);
});

test("web run failures identify their stage and expose sanitized messages", async () => {
  const agent = agentFailure(new Error("provider failed at D:\\private\\agent.ts with api_key=sk-super-secret"));
  assert.deepEqual(agent, { category: "agent", stage: "agent", code: "AGENT_RUN_FAILED", message: "provider failed at <local-path> with api_key=<redacted>" });
  assert.deepEqual(sqlExecutionFailure(new Error("SQLITE_ERROR: no such table: absent")), {
    category: "sql_execution", stage: "sql_execution", code: "SQL_EXECUTION_FAILED", message: "SQLITE_ERROR: no such table: absent",
  });
  assert.deepEqual(birdEvaluationFailure({ caseId: "1110", ex: null, evaluator: "local-bird-ex", error: "Local BIRD EX could not execute both result sets." }, true), {
    category: "bird_evaluation", stage: "bird_ex", code: "BIRD_EX_FAILED", message: "Local BIRD EX could not execute both result sets.",
  });
  assert.deepEqual(birdEvaluationFailure({ caseId: "1110", ex: false, evaluator: "local-bird-ex", error: "No SQL was generated." }, false), {
    category: "agent", stage: "sql_generation", code: "SQL_NOT_GENERATED", message: "No SQL was generated.",
  });
  assert.equal(birdEvaluationFailure({ caseId: "1110", ex: true, evaluator: "local-bird-ex" }, true), undefined);
  assert.deepEqual(webFailure("bird_evaluation", "bird_ex", "BIRD_EX_FAILED", "Request rejected: Bearer abc.def?token=private"), {
    category: "bird_evaluation", stage: "bird_ex", code: "BIRD_EX_FAILED", message: "Request rejected: Bearer <redacted>",
  });
});

test("web database discovery resolves flat SQLite files and rejects invalid sample limits", async () => {
  const root = mkdtempSync(join(tmpdir(), "nl2sql-web-discovery-"));
  try {
    writeFileSync(join(root, "flat.sqlite"), "");
    const databases = discoverDatabases(root);
    assert.equal(databases.length, 1);
    assert.equal(databases[0].path, join(root, "flat.sqlite"));
  } finally { rmSync(root, { recursive: true, force: true }); }
  for (const limit of ["NaN", "Infinity", "0", "-1", "1.5", "nope"]) {
    const response = await fetch(`${origin}/api/databases/financial/sample?table=account&limit=${limit}`);
    assert.equal(response.status, 400, `limit=${limit}`);
  }
});

test("web run serialization preserves aggregate accounting without assistant or provider internals", () => {
  const usage = { input: 30, output: 7, total: 37, reasoning: 0 };
  const run: AgentRun = {
    method: "proposed", caseId: "web-test", sql: "SELECT 1", sqlSource: "verified_tool", sqlVerification: "executed",
    rawResponse: "hidden-assistant-text", usage, latencyMs: 100, modelRequests: 2, toolCalls: [], skills: ["schema-linking"], thinkingOffVerified: true,
    error: "Failed request sk-unit-test-secret",
    trace: {
      prompt: "private-prompt", model: {}, providerRequests: [{ requestNumber: 1, startedAt: "", payload: { apiKey: "sk-provider-secret" } }],
      assistantMessages: [{ type: "thinking", text: "hidden-reasoning" }], usageComplete: true, usageObservedRequests: 2, observedUsage: usage,
      usageAccounting: "aggregate", repairRoundsDefinition: "changed SQL",
    },
  };
  const visible = publicRun(run);
  assert.deepEqual(visible.usage, usage);
  assert.equal(visible.usageObservedRequests, 2);
  assert.equal(visible.usageComplete, true);
  assert.equal(visible.sqlSource, "verified_tool");
  assert.equal(visible.sqlVerification, "executed");
  assert.match(visible.error!, /redacted-api-key/);
  assert.doesNotMatch(JSON.stringify(visible), /hidden-assistant|private-prompt|sk-provider|hidden-reasoning|providerRequests|rawResponse|assistantMessages/);
});

test("web port configuration rejects partial or out-of-range values", () => {
  assert.equal(resolveWebPort(), 8787);
  assert.equal(resolveWebPort("9000"), 9000);
  for (const value of ["0", "65536", "8787junk", "-1", "NaN", "1.5"]) assert.throws(() => resolveWebPort(value), /NL2SQL_WEB_PORT/);
});

test("web server serves only built frontend files and keeps project secrets private", async (t) => {
  for (const path of ["/.env", "/%2e%2e/.env", "/src/config.ts", "/api/not-found"]) {
    const response = await fetch(`${origin}${path}`);
    assert.equal(response.status, 404, path);
  }
  if (!existsSync(join(projectRoot, "web", "dist", "index.html"))) { t.diagnostic("No frontend build exists; static HTML check omitted."); return; }
  const response = await fetch(`${origin}/`);
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") || "", /text\/html/);
  const html = await response.text();
  const asset = html.match(/src="(\/assets\/[^"\s]+\.js)"/u)?.[1];
  assert.ok(asset, "Built HTML references a JavaScript asset.");
  const script = await fetch(`${origin}${asset}`);
  assert.equal(script.status, 200);
  assert.match(script.headers.get("content-type") || "", /javascript/);
});

