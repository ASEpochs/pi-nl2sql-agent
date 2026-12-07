import "../src/load-env.mjs";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { assertProviderCredential, configuredModelId, projectRoot, resolveSelectableModelId, experimentConfig } from "../src/config.js";

// Exercise the actual Web/SSE/EX path in a private local server so that this
// diagnostic does not evict the user's browser history. Gold stays in the
// existing isolated EX subprocess and is never read by this runner.
process.env.NL2SQL_WEB_NO_LISTEN = "1";
const { server, selectedCases } = await import("../web/server.js");
const { values } = parseArgs({ options: {
  cases: { type: "string" }, model: { type: "string", default: configuredModelId() },
  repeats: { type: "string", default: "1" }, label: { type: "string", default: "selected-16" },
} });
const modelId = resolveSelectableModelId(values.model);
const repeats = Number(values.repeats);
if (!Number.isInteger(repeats) || repeats < 1 || repeats > 3) throw new Error("repeats must be 1..3");
const requestedIds = values.cases?.split(",");
const allCases = selectedCases();
if (requestedIds?.some((id) => !allCases.some((item) => item.id === id))) throw new Error("Unknown selected case ID");
const cases = allCases.filter((item) => !requestedIds || requestedIds.includes(item.id));
assertProviderCredential();
if (!cases.length) throw new Error("Cases are required");
const sourceFiles = ["src/config.ts", "src/agent/nl2sql-agent.ts", "src/agent/provider-usage.ts", "src/agent/model-request-timeout.ts",
  "extensions/nl2sql-tools.ts", "src/database/readonly-sqlite.ts", "src/database/sqlite-query-worker.mjs", "src/evaluation/bird.ts",
  "web/server.ts", "configs/models.json", "configs/experiment.json", "benchmarks/bird/selected_cases.json", "benchmarks/bird/data-provenance.json",
  "skills/schema-linking/SKILL.md", "skills/sql-planning/SKILL.md", "skills/sql-verification/SKILL.md", "scripts/review-web-cases.ts"];
const hashSources = () => Object.fromEntries(sourceFiles.map((file) => [file, createHash("sha256").update(readFileSync(join(projectRoot, file))).digest("hex")]));
const sourceHashes = hashSources();
const generatedAt = new Date().toISOString();
const outputDirectory = join(projectRoot, "results", "validation");
mkdirSync(outputDirectory, { recursive: true });
const filename = `web-case-review-${values.label!.replace(/[^a-zA-Z0-9-]/g, "-")}-${generatedAt.replace(/[:.]/g, "-")}.json`;
const output = join(outputDirectory, filename);
type Event = { type: string; data: any; receivedMs: number };
const records: any[] = [];
let status = "running";
const persist = () => writeFileSync(output, JSON.stringify({
  schemaVersion: 1, generatedAt, updatedAt: new Date().toISOString(), status,
  protocol: { modelId, thinking: "off", temperature: 0, maxOutputTokens: 1200,
    population: "Existing Web selection only, not full BIRD or a held-out benchmark", caseIds: cases.map((item) => item.id), repeats,
    order: "Sequential; baseline/agent order alternates by case index and repeat; fresh Pi session per run; no retries or result selection",
    measurement: "Usage is the Web API's aggregate of all provider requests; null/incomplete usage is not zero. AgentRun latency excludes final Web SQL/EX; wallMs includes the HTTP/SSE lifecycle.",
    evaluator: "Existing local-bird-ex via bounded child process; Gold never enters the runner or Agent", limits: experimentConfig.limits,
    sourceHashes, sourceUnchangedAtCheckpoint: JSON.stringify(hashSources()) === JSON.stringify(sourceHashes),
  }, cases, records,
}, null, 2));

await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const address = server.address();
if (!address || typeof address === "string") throw new Error("No local server address");
const origin = `http://127.0.0.1:${address.port}`;
persist();
console.log(`Evidence: ${output}`);
try {
  for (let repeat = 1; repeat <= repeats; repeat++) {
    for (const [index, item] of cases.entries()) {
      const methods = (index + repeat) % 2 ? ["baseline", "proposed"] : ["proposed", "baseline"];
      for (const method of methods) {
        const events: Event[] = [];
        const started = performance.now();
        let transportError: string | undefined;
        try {
          const response = await fetch(`${origin}/api/query`, {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ caseId: item.id, method, modelId }), signal: AbortSignal.timeout(160_000),
          });
          if (!response.ok) throw new Error(`HTTP ${response.status}: ${await response.text()}`);
          if (!response.body) throw new Error("Missing SSE body");
          const reader = response.body.getReader();
          const decoder = new TextDecoder();
          let buffer = "";
          while (true) {
            const { value, done } = await reader.read();
            buffer += decoder.decode(value ?? new Uint8Array(), { stream: !done });
            const parts = buffer.split(/\r?\n\r?\n/);
            buffer = parts.pop() ?? "";
            for (const part of parts) {
              const type = part.match(/(?:^|\n)event:\s*([^\r\n]+)/)?.[1]?.trim();
              const data = part.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trim()).join("\n");
              if (type && data) events.push({ type, data: JSON.parse(data), receivedMs: Math.round(performance.now() - started) });
            }
            if (done) break;
          }
        } catch (error) { transportError = (error instanceof Error ? error.message : String(error)).replace(/sk-[\w-]+/g, "<redacted>"); }
        const complete = events.findLast((event) => event.type === "complete")?.data;
        records.push({ caseId: item.id, difficulty: item.difficulty, dbId: item.dbId, method, modelId, repeat,
          wallMs: Math.round(performance.now() - started), complete: complete ?? null, events, ...(transportError ? { transportError } : {}) });
        persist();
        console.log(`${records.length}/${cases.length * repeats * 2} case=${item.id} ${method} EX=${complete?.ex ?? "null"} tokens=${complete?.usage?.total ?? "null"} timeMs=${complete?.latencyMs ?? "null"} requests=${complete?.modelRequests ?? "null"} tools=${complete?.toolCallCount ?? "null"}`);
      }
    }
  }
  status = "completed";
} finally {
  if (status === "running") status = "interrupted";
  persist();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}
