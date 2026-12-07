import "../src/load-env.mjs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { basename, resolve } from "node:path";
import { parseArgs } from "node:util";
import { runNl2SqlAgent, type AgentRun } from "../src/agent/nl2sql-agent.js";
import { assertProviderCredential, configuredModelId, configuredProvider, experimentConfig, modelsConfigPath } from "../src/config.js";
import { assertModelAvailable } from "../src/agent/provider-preflight.js";
import { resolveBenchmarkManifest } from "../src/evaluation/benchmark-selection.js";
import {
  BIRD_SELECTION_SEED,
  evaluateBirdSql,
  loadBirdEvaluationReferences,
  loadBirdMiniDev,
  selectBirdCases,
  type BirdCase,
  type BirdDifficulty,
  type SelectedBirdCase,
} from "../src/evaluation/bird.js";

interface BenchmarkRecord extends AgentRun {
  readonly wallMs: number;
  readonly difficulty: BirdDifficulty;
  readonly dbId: string;
  readonly question: string;
  readonly evidence: string;
  readonly executionCorrect: boolean;
  readonly evaluationError?: string;
}

interface BenchmarkOutput {
  readonly schemaVersion: 1;
  readonly generatedAt: string;
  readonly status: "running" | "completed" | "failed";
  readonly mode: "smoke" | "full";
  readonly seed: number;
  readonly dataset: { repository: string; revision: string; questionFile: string };
  readonly protocol: unknown;
  readonly records: readonly BenchmarkRecord[];
  readonly failure?: string;
}

const { values } = parseArgs({
  options: {
    mode: { type: "string", default: "smoke" },
    "data-dir": { type: "string" },
    "output-dir": { type: "string", default: "results" },
    revision: { type: "string" },
    "baseline-schema": { type: "string", default: "compact" },
    selection: { type: "string", default: "selected" },
    "selection-manifest": { type: "string" },
    methods: { type: "string", default: "baseline,proposed" },
    "exclude-manifest": { type: "string", multiple: true },
    seed: { type: "string" },
    limit: { type: "string" },
    "skip-preflight": { type: "boolean", default: false },
  },
});
const mode = values.mode === "full" ? "full" : values.mode === "smoke" ? "smoke" : undefined;
if (!mode) throw new Error("--mode must be smoke or full.");
const benchmarkMode: "smoke" | "full" = mode;
assertProviderCredential();
if (values["baseline-schema"] !== "full" && values["baseline-schema"] !== "compact") throw new Error("--baseline-schema must be full or compact.");
const baselineSchema = values["baseline-schema"];
if (!["selected", "holdout", "all", "sample50", "manifest"].includes(values.selection!)) throw new Error("--selection must be selected, holdout, all, sample50 or manifest.");
if ((values.selection === "manifest") !== Boolean(values["selection-manifest"])) throw new Error("--selection manifest requires --selection-manifest and vice versa.");
const requestedMethods = values.methods!.split(",");
if (!requestedMethods.length || new Set(requestedMethods).size !== requestedMethods.length || requestedMethods.some((method) => method !== "baseline" && method !== "proposed")) throw new Error("--methods must contain baseline and/or proposed without duplicates.");
if (values.selection !== "holdout" && values["exclude-manifest"]?.length) throw new Error("--exclude-manifest requires --selection holdout.");

const artifacts = loadBirdMiniDev({ dataRoot: values["data-dir"], datasetRevision: values.revision });
const developmentCases = await resolveSelectedCases(artifacts.cases, benchmarkMode);
const developmentIds = new Set((await resolveSelectedCases(artifacts.cases, "full")).map((item) => item.id));
const excludedIds = new Set<string>();
for (const path of values["exclude-manifest"] ?? []) {
  const manifest = JSON.parse(await readFile(resolve(path), "utf8")) as { cases?: Array<{ id: string }> };
  if (!Array.isArray(manifest.cases)) throw new Error(`Invalid exclusion manifest: ${path}`);
  for (const item of manifest.cases) excludedIds.add(String(item.id));
}
const holdoutSeed = values.seed === undefined ? 20261102 : Number(values.seed);
if (!Number.isSafeInteger(holdoutSeed) || holdoutSeed < 0) throw new Error("--seed must be a nonnegative safe integer.");
const missingDatabaseIds = values.selection === "all" ? artifacts.cases.filter((item) => !item.databasePath).map((item) => item.id) : [];
const pool = values.selection === "manifest"
  ? resolveBenchmarkManifest(JSON.parse(await readFile(resolve(values["selection-manifest"]!), "utf8")), artifacts.cases)
  : values.selection === "all"
  ? artifacts.cases.filter((item) => item.databasePath).sort((a, b) => Number(a.id) - Number(b.id))
  : values.selection === "sample50"
  ? selectBirdCases(artifacts.cases.filter((item) => item.databasePath), { moderate: 25, challenging: 25 }, holdoutSeed)
  : values.selection === "holdout"
  ? selectBirdCases(artifacts.cases.filter((item) => !developmentIds.has(item.id) && !excludedIds.has(item.id) && item.databasePath), benchmarkMode === "smoke" ? { moderate: 2, challenging: 2 } : { moderate: 8, challenging: 8 }, holdoutSeed)
  : developmentCases;
const limit = values.limit === undefined ? pool.length : Number(values.limit);
if (!Number.isInteger(limit) || limit < 1 || limit > pool.length) throw new Error(`--limit must be 1..${pool.length}.`);
const selected = pool.slice(0, limit);
if (!values["skip-preflight"]) await assertModelAvailable();
const caseById = new Map(artifacts.cases.map((item) => [item.id, item]));
const references = loadBirdEvaluationReferences(artifacts, selected.map((item) => item.id));
const records: BenchmarkRecord[] = [];
const outputDirectory = resolve(values["output-dir"]!);
await mkdir(resolve(outputDirectory, "predictions"), { recursive: true });
await mkdir(resolve(outputDirectory, "metrics"), { recursive: true });
const label = `${benchmarkMode}-${values.selection}-${baselineSchema}-${new Date().toISOString().replace(/[:.]/g, "-")}`;
const generatedAt = new Date().toISOString();
const selectionSeed = values.selection === "holdout" || values.selection === "sample50" ? holdoutSeed : BIRD_SELECTION_SEED;
const selectionManifestPath = resolve(outputDirectory, "selections", `${label}.json`);
await mkdir(resolve(outputDirectory, "selections"), { recursive: true });
await writeFile(selectionManifestPath, JSON.stringify({
  seed: selectionSeed,
  selection: { moderate: selected.filter((item) => item.difficulty === "moderate").length, challenging: selected.filter((item) => item.difficulty === "challenging").length },
  dataset: artifacts.datasetSource, cases: selected,
}, null, 2), "utf8");
const modelsConfig = JSON.parse(await readFile(modelsConfigPath, "utf8"));
const modelConfig = modelsConfig.providers[configuredProvider()].models.find((item: { id: string }) => item.id === configuredModelId());
const implementationFiles = [
  "src/config.ts", "src/load-env.mjs", "src/agent/nl2sql-agent.ts", "src/agent/model-request-timeout.ts",
  "src/agent/compact-schema.ts", "src/agent/schema-retrieval.ts", "src/agent/thinking-off.ts", "src/agent/provider-preflight.ts", "src/agent/provider-usage.ts",
  "src/agent/skill-instructions.ts",
  "src/agent/value-grounding.ts",
  "src/database/readonly-sqlite.ts", "src/database/sqlite-query-worker.mjs", "src/evaluation/bird.ts",
  "src/evaluation/benchmark-selection.ts",
  "extensions/nl2sql-tools.ts", "scripts/run-benchmark.ts", "configs/models.json", "configs/experiment.json",
  "skills/schema-linking/SKILL.md", "skills/sql-planning/SKILL.md", "skills/sql-verification/SKILL.md",
];
const implementationHashes: Record<string, string> = {};
for (const path of implementationFiles) {
  if (existsSync(path)) implementationHashes[path] = createHash("sha256").update(await readFile(path)).digest("hex");
}
const protocol = {
  model: configuredModelId(), provider: configuredProvider(), thinkingLevel: "off",
  baselineSchema, selection: values.selection, selectedCaseIds: selected.map((item) => item.id),
  requestedMethods, inputSelectionManifest: values["selection-manifest"] ?? null,
  inputSelectionManifestSha256: values["selection-manifest"] ? createHash("sha256").update(await readFile(resolve(values["selection-manifest"]))).digest("hex") : null,
  excludedCaseIds: [...excludedIds].sort(),
  selectionEligibility: values.selection === "manifest" ? "Predeclared case identities from the supplied manifest; prompt fields resolved from the dataset, never from manifest overrides." : values.selection === "sample50" ? "Seeded sample of 25 moderate and 25 challenging cases with local SQLite databases; may include previously observed cases." : values.selection === "all" ? "All moderate and challenging cases with a local SQLite database; missing databases are listed separately." : values.selection === "holdout" ? "Outside development selection and listed exclusions, with a local SQLite database available before sampling." : "Fixed development selection; missing databases are recorded as failures.",
  missingDatabaseIds,
  selectionManifestPath,
  executionOrder: "Alternate baseline-first and proposed-first by case index; no concurrent provider calls.",
  samplingParams: modelConfig?.samplingParams, maxOutputTokens: modelConfig?.maxTokens,
  experiment: experimentConfig, implementationHashes,
  skillsLoading: "Question-selected Pi skills; adaptive prompt loads common rules and applicable planning sections locally, without a classifier request.",
  proposedStrategy: "Adaptive lexical retrieval with explicit-column coverage, column types, FK paths and bounded categorical value samples audited separately from model tools; no tools initially; full schema and tools on compile failure.",
};
let status: BenchmarkOutput["status"] = "running";
let failure: string | undefined;

await persist();
try {
  for (const [caseIndex, selectedCase] of selected.entries()) {
    const item = caseById.get(selectedCase.id);
    const order = caseIndex % 2 === 0 ? ["baseline", "proposed"] as const : ["proposed", "baseline"] as const;
    for (const method of order.filter((method) => requestedMethods.includes(method))) {
      const record = item?.databasePath
        ? await runMethod(item, method)
        : failedRecord(selectedCase, method, `SQLite database for BIRD case ${selectedCase.id} (${selectedCase.dbId}) was not found.`);
      records.push(record);
      await persist();
      console.log(`${method} ${selectedCase.id}: ${record.executionCorrect ? "correct" : "incorrect"} (${record.latencyMs} ms)`);
      if (record.trace?.providerRequests.some((request) => request.httpStatus && request.httpStatus >= 400)) throw new Error("Provider rejected a request; stopped benchmark to avoid repeated failed calls. Inspect the saved trace.");
    }
  }
  status = "completed";
} catch (error) {
  status = "failed";
  failure = safeError(error);
  console.error(`Benchmark stopped after ${records.length} method runs: ${failure}`);
  process.exitCode = 1;
} finally {
  await persist();
}
console.log(`Saved ${records.length} method runs under ${outputDirectory}.`);

async function runMethod(item: BirdCase, method: AgentRun["method"]): Promise<BenchmarkRecord> {
  const startedAt = performance.now();
  try {
    const run = await runNl2SqlAgent({
      id: item.id,
      dbId: item.dbId,
      question: item.question,
      evidence: item.evidence,
      databasePath: item.databasePath!,
    }, method, { baselineSchema });
    const reference = references.get(item.id);
    if (!reference) throw new Error(`Reference SQL for BIRD case ${item.id} was not loaded.`);
    const evaluation = run.sql
      ? evaluateBirdSql({ databasePath: item.databasePath!, predictedSql: run.sql, referenceSql: reference.referenceSql })
      : { correct: false, error: run.error ?? "No prediction." };
    return {
      ...run,
      wallMs: Math.round(performance.now() - startedAt),
      difficulty: item.difficulty,
      dbId: item.dbId,
      question: item.question,
      evidence: item.evidence,
      executionCorrect: evaluation.correct,
      ...(evaluation.error ? { evaluationError: evaluation.error } : {}),
    };
  } catch (error) {
    return failedRecord(item, method, safeError(error), Math.round(performance.now() - startedAt));
  }
}

function failedRecord(
  item: Pick<BirdCase, "id" | "dbId" | "difficulty" | "question" | "evidence">,
  method: AgentRun["method"],
  error: string,
  latencyMs = 0,
): BenchmarkRecord {
  return {
    method,
    caseId: item.id,
    sql: null,
    rawResponse: "",
    usage: { input: null, output: null, total: null, reasoning: null },
    latencyMs,
    wallMs: latencyMs,
    toolCalls: [],
    skills: [],
    thinkingOffVerified: false,
    modelRequests: 0,
    error,
    difficulty: item.difficulty,
    dbId: item.dbId,
    question: item.question,
    evidence: item.evidence,
    executionCorrect: false,
    evaluationError: error,
  };
}

function currentOutput(): BenchmarkOutput {
  return {
    schemaVersion: 1,
    generatedAt,
    status,
    mode: benchmarkMode,
    seed: selectionSeed,
    dataset: {
      repository: artifacts.datasetSource.repository,
      revision: artifacts.datasetSource.revision,
      questionFile: artifacts.datasetSource.questionFile,
    },
    protocol,
    records,
    ...(failure ? { failure } : {}),
  };
}

async function persist(): Promise<void> {
  const output = currentOutput();
  await writeFile(resolve(outputDirectory, "predictions", `${label}.json`), `${JSON.stringify(output, null, 2)}\n`, "utf8");
  await writeFile(resolve(outputDirectory, "metrics", `${label}.json`), `${JSON.stringify(summarise(output), null, 2)}\n`, "utf8");
}

async function resolveSelectedCases(cases: readonly BirdCase[], currentMode: "smoke" | "full"): Promise<SelectedBirdCase[]> {
  if (currentMode === "smoke") return selectBirdCases(cases, { moderate: 2, challenging: 2 }, BIRD_SELECTION_SEED);
  const manifestPath = resolve("benchmarks", "bird", "selected_cases.json");
  if (existsSync(manifestPath)) {
    const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as { cases?: SelectedBirdCase[] };
    if (manifest.cases?.length === 16) return manifest.cases;
  }
  return selectBirdCases(cases, { moderate: 8, challenging: 8 }, BIRD_SELECTION_SEED);
}

function summarise(output: BenchmarkOutput) {
  return {
    schemaVersion: 1,
    generatedAt: output.generatedAt,
    source: basename("benchmark-output"),
    groups: ["baseline", "proposed"].flatMap((method) => ["moderate", "challenging"].map((difficulty) => {
      const group = output.records.filter((item) => item.method === method && item.difficulty === difficulty);
      return {
        method,
        difficulty,
        cases: group.length,
        executionAccuracy: average(group.map((item) => item.executionCorrect ? 1 : 0)),
        avgInputTokens: averageNullable(group.map((item) => item.usage.input)),
        avgOutputTokens: averageNullable(group.map((item) => item.usage.output)),
        avgTotalTokens: averageNullable(group.map((item) => item.usage.total)),
        avgLatencyMs: average(group.map((item) => item.latencyMs)),
        p50LatencyMs: percentile(group.map((item) => item.latencyMs), 0.5),
        p95LatencyMs: percentile(group.map((item) => item.latencyMs), 0.95),
        avgToolCalls: average(group.map((item) => item.toolCalls.length)),
      };
    })),
  };
}

function average(values: readonly number[]): number | null {
  return values.length ? Number((values.reduce((sum, value) => sum + value, 0) / values.length).toFixed(3)) : null;
}

function averageNullable(values: readonly (number | null)[]): number | null {
  const numbers = values.filter((value): value is number => typeof value === "number" && Number.isFinite(value));
  return numbers.length === values.length ? average(numbers) : null;
}

function percentile(values: readonly number[], quantile: number): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.min(sorted.length - 1, Math.ceil(quantile * sorted.length) - 1)]!;
}

function safeError(error: unknown): string {
  return (error instanceof Error ? error.message : String(error))
    .replace(/sk-[A-Za-z0-9_-]+/g, "<redacted-api-key>")
    .slice(0, 500);
}
