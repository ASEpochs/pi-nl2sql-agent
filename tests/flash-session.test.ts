import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { runNl2SqlAgent } from "../src/agent/nl2sql-agent.js";
import { modelsConfigPath, configuredProvider } from "../src/config.js";
import { payloadHasThinkingOff } from "../src/agent/thinking-off.js";

test("provider switch follows one active key and rejects ambiguous credentials", () => {
  assert.equal(configuredProvider({ AOKAPI_API_KEY: "fixture" }), "aokapi");
  assert.equal(configuredProvider({ SILICONFLOW_API_KEY: "fixture" }), "siliconflow");
  assert.throws(() => configuredProvider({ AOKAPI_API_KEY: "a", SILICONFLOW_API_KEY: "b" }), /Both provider keys/);
  assert.equal(configuredProvider({ AOKAPI_API_KEY: "a", SILICONFLOW_API_KEY: "b", PI_NL2SQL_PROVIDER: "siliconflow" }), "siliconflow");
  assert.throws(() => configuredProvider({ PI_NL2SQL_PROVIDER: "unknown" }), /must be/);
  assert.equal(payloadHasThinkingOff({ thinking: { type: "disabled" } }), true);
  assert.equal(payloadHasThinkingOff({ thinking: { type: "enabled" } }), false);
});

type Reply = { tool?: string; sql?: string; text?: string; status?: number };

async function fixture(replies: Reply[], run: (runtime: ModelRuntime, databasePath: string, payloads: any[]) => Promise<void>) {
  const previousProvider = process.env.PI_NL2SQL_PROVIDER;
  process.env.PI_NL2SQL_PROVIDER = "aokapi";
  const root = mkdtempSync(join(tmpdir(), "pi-flash-session-"));
  const databasePath = join(root, "fixture.sqlite");
  const db = new DatabaseSync(databasePath);
  db.exec("CREATE TABLE items(id INTEGER PRIMARY KEY, category TEXT); INSERT INTO items VALUES(1,'a'),(2,'b');");
  db.close();
  const payloads: any[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const part of req) body += part;
    payloads.push(JSON.parse(body));
    const reply = replies[payloads.length - 1];
    if (!reply || reply.status) {
      res.writeHead(reply?.status ?? 500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "fixture channel unavailable" } }));
      return;
    }
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    const chunk = (delta: unknown, finish_reason: string | null, usage?: unknown) => res.write(`data: ${JSON.stringify({ id: "fixture", object: "chat.completion.chunk", created: 1, model: "deepseek-v4.1-flash", choices: [{ index: 0, delta, finish_reason }], ...(usage ? { usage } : {}) })}\n\n`);
    chunk(reply.tool ? { role: "assistant", tool_calls: [{ index: 0, id: `call_${payloads.length}`, type: "function", function: { name: reply.tool, arguments: JSON.stringify({ sql: reply.sql }) } }] } : { role: "assistant", content: reply.text }, null);
    chunk({}, reply.tool ? "tool_calls" : "stop", { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, completion_tokens_details: { reasoning_tokens: 0 } });
    res.end("data: [DONE]\n\n");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const runtime = await ModelRuntime.create({ modelsPath: modelsConfigPath, refreshOnCreate: false });
    runtime.registerProvider("aokapi", { baseUrl: `http://127.0.0.1:${address.port}/v1`, apiKey: "fixture-only" });
    await run(runtime, databasePath, payloads);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(root, { recursive: true, force: true });
    if (previousProvider === undefined) delete process.env.PI_NL2SQL_PROVIDER;
    else process.env.PI_NL2SQL_PROVIDER = previousProvider;
  }
}

const input = (databasePath: string) => ({ id: "offline-fixture", dbId: "fixture", question: "List item identifiers.", evidence: "", databasePath });

test("adaptive Pi session receives typed schema and audited categorical samples without extra model calls", async () => {
  await fixture([{ text: "SELECT id FROM items WHERE category = 'a'" }], async (runtime, path, payloads) => {
    const result = await runNl2SqlAgent({ ...input(path), question: "List identifiers in category a.", evidence: "category = 'a'" }, "proposed", { runtime, modelId: "deepseek-v4.1-flash" });
    assert.equal(result.error, undefined);
    assert.equal(result.modelRequests, 1);
    assert.equal(result.toolCalls.length, 0);
    assert.equal(result.thinkingOffVerified, true);
    const sample = result.trace?.groundingSamples?.[0];
    assert.equal(sample?.table, "items");
    assert.equal(sample?.column, "category");
    assert.deepEqual(sample?.values, ["a", "b"]);
    assert.match(result.trace?.prompt || "", /"category" TEXT/);
    assert.match(result.trace?.prompt || "", /non-exhaustive/);
    assert.match(JSON.stringify(payloads[0].messages), /Observed categorical samples/);
    assert.doesNotMatch(JSON.stringify(payloads[0].messages), /referenceSql|referenceResults/);
  });
});

test("real Pi session stops after successful submit without a redundant model request", async () => {
  await fixture([{ tool: "submit_sql", sql: "SELECT id FROM items" }], async (runtime, path, payloads) => {
    const result = await runNl2SqlAgent(input(path), "proposed", { runtime, modelId: "deepseek-v4.1-flash", strategy: "full" });
    assert.equal(result.error, undefined);
    assert.equal(result.sql, "SELECT id FROM items");
    assert.equal(result.sqlVerification, "validated");
    assert.equal(result.modelRequests, 1);
    assert.equal(payloads.length, 1);
    assert.equal(result.usage.total, 120);
    assert.equal(result.thinkingOffVerified, true);
    assert.equal(payloads[0].thinking.type, "disabled");
    assert.deepEqual(payloads[0].tools.map((tool: any) => tool.function.name), ["get_sample_values", "execute_sql", "submit_sql"]);
    assert.doesNotMatch(JSON.stringify(payloads[0].messages), /expert coding assistant|Pi documentation|Additional docs|ASEpochs|\.codex/);
  });
});

test("failed submission receives real SQLite error and repairs inside the same Pi session", async () => {
  await fixture([{ tool: "submit_sql", sql: "SELECT missing FROM items" }, { tool: "submit_sql", sql: "SELECT id FROM items" }], async (runtime, path, payloads) => {
    const result = await runNl2SqlAgent(input(path), "proposed", { runtime, modelId: "deepseek-v4.1-flash", strategy: "full" });
    assert.equal(result.error, undefined);
    assert.equal(result.sql, "SELECT id FROM items");
    assert.equal(result.modelRequests, 2);
    assert.equal(result.repairRounds, 1);
    assert.equal(result.usage.total, 240);
    assert.match(JSON.stringify(payloads[1].messages), /no such column: missing/);
  });
});

test("plain text answer is checked locally; compile error alone triggers follow-up", async () => {
  await fixture([{ text: "```sql\nSELECT missing FROM items\n```" }, { text: "```sql\nSELECT id FROM items\n```" }], async (runtime, path, payloads) => {
    const result = await runNl2SqlAgent(input(path), "proposed", { runtime, modelId: "deepseek-v4.1-flash" });
    assert.equal(result.error, undefined);
    assert.equal(result.sql, "SELECT id FROM items");
    assert.equal(result.sqlVerification, "validated");
    assert.equal(result.localChecks?.length, 2);
    assert.equal(result.modelRequests, 2);
    assert.equal(result.repairRounds, 1);
    assert.equal(result.toolCalls.length, 0);
    assert.match(JSON.stringify(payloads[1].messages), /SQLite compilation rejected/);
    assert.ok(!payloads[0].tools?.length);
    assert.deepEqual(payloads[1].tools.map((tool: any) => tool.function.name), ["get_sample_values", "execute_sql", "submit_sql"]);
    assert.match(JSON.stringify(payloads[1].messages), /Complete SQLite schema/);
  });
});

test("channel rejection produces one recorded failed call, missing usage, and no hidden retry", async () => {
  await fixture([{ status: 503 }], async (runtime, path, payloads) => {
    const result = await runNl2SqlAgent(input(path), "proposed", { runtime, modelId: "deepseek-v4.1-flash" });
    assert.ok(result.error);
    assert.equal(payloads.length, 1);
    assert.equal(result.modelRequests, 1);
    assert.equal(result.usage.total, null);
    assert.equal(result.trace?.usageComplete, false);
    assert.equal(result.trace?.providerRequests[0]?.httpStatus, 503);
    assert.equal(result.sql, null);
  });
});

test("valid plain SQL ends after one request and semantic correctness is not inferred from compilation", async () => {
  await fixture([{ text: "SELECT id FROM items WHERE id < 0" }], async (runtime, path, payloads) => {
    const result = await runNl2SqlAgent(input(path), "proposed", { runtime, modelId: "deepseek-v4.1-flash" });
    assert.equal(result.sql, "SELECT id FROM items WHERE id < 0");
    assert.equal(result.sqlVerification, "validated");
    assert.equal(result.error, undefined);
    assert.equal(payloads.length, 1);
    assert.equal(result.localChecks?.length, 1);
    assert.equal(result.repairRounds, 0);
  });
});

test("repeated invalid text SQL stops at the repair budget and does not return a known failed candidate", async () => {
  await fixture([{ text: "SELECT missing1 FROM items" }, { text: "SELECT missing2 FROM items" }, { text: "SELECT missing3 FROM items" }], async (runtime, path, payloads) => {
    const result = await runNl2SqlAgent(input(path), "proposed", { runtime, modelId: "deepseek-v4.1-flash" });
    assert.equal(result.sql, null);
    assert.ok(result.error);
    assert.equal(payloads.length, 3);
    assert.equal(result.localChecks?.length, 3);
    assert.equal(result.repairRounds, 2);
    assert.equal(result.usage.total, 360);
  });
});

test("direct baseline uses the same complete compact schema without custom tools or repair requests", async () => {
  await fixture([{ text: "SELECT id FROM items" }], async (runtime, path, payloads) => {
    const result = await runNl2SqlAgent(input(path), "baseline", { runtime, modelId: "deepseek-v4.1-flash" });
    assert.equal(result.sql, "SELECT id FROM items");
    assert.equal(result.sqlVerification, "unverified");
    assert.equal(payloads.length, 1);
    assert.ok(!payloads[0].tools?.length);
    assert.deepEqual(result.skills, []);
    assert.match(JSON.stringify(payloads[0].messages), /INTEGER PK/);
    assert.doesNotMatch(JSON.stringify(payloads[0].messages), /"nullable"/);
  });
});
