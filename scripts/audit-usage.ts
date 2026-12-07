import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import { parseArgs } from "node:util";
import type { AgentRun, TokenUsage } from "../src/agent/nl2sql-agent.js";
import { aggregateProviderUsage, providerUsageAccounting } from "../src/agent/provider-usage.js";

interface AuditRecord extends AgentRun {
  readonly difficulty: "moderate" | "challenging";
  readonly executionCorrect: boolean;
}

interface Experiment {
  readonly schemaVersion: number;
  readonly generatedAt: string;
  readonly records: readonly AuditRecord[];
  readonly [key: string]: unknown;
}

const { values } = parseArgs({ options: {
  source: { type: "string", default: "results/predictions/full-2026-10-21T16-35-47-504Z.json" },
  output: { type: "string" },
  metrics: { type: "string" },
} });
const sourcePath = resolve(values.source!);
const outputPath = resolve(values.output ?? sourcePath.replace(/\.json$/i, "-audited.json"));
const metricsPath = resolve(values.metrics ?? resolve(dirname(outputPath), "../metrics", basename(outputPath)));
assert.equal(new Set([sourcePath, outputPath, metricsPath]).size, 3, "Source and output paths must be different.");
assert.ok(!existsSync(outputPath) && !existsSync(metricsPath), "Audited outputs already exist; use new --output and --metrics paths.");

// Offline only: no dotenv, API clients, database execution, or Gold SQL loading.
const sourceBytes = await readFile(sourcePath);
const sourceSha256 = sha256(sourceBytes);
const source = JSON.parse(sourceBytes.toString("utf8")) as Experiment;
assert.equal(source.status, "completed", "Only completed experiment files can be audited.");
assert.ok(Array.isArray(source.records) && source.records.length > 0, "No experiment records.");
const changes: unknown[] = [];
const coverage: unknown[] = [];
const records = source.records.map((record): AuditRecord => {
  assert.ok(record.trace, `Missing request trace: ${record.method}/${record.caseId}`);
  assert.equal(record.trace.providerRequests.length, record.modelRequests, "Request count differs from recorded requests.");
  const aggregate = aggregateProviderUsage(record.trace.providerRequests);
  const before = accountingFields(record);
  const corrected: AuditRecord = {
    ...record,
    usage: aggregate.usage,
    trace: {
      ...record.trace,
      usageComplete: aggregate.usageComplete,
      usageObservedRequests: aggregate.usageObservedRequests,
      observedUsage: aggregate.observedUsage,
      usageAccounting: providerUsageAccounting,
    },
  };
  const after = accountingFields(corrected);
  if (JSON.stringify(before) !== JSON.stringify(after)) {
    changes.push({
      method: record.method, caseId: record.caseId, before, after,
      reason: aggregate.usageComplete
        ? record.usage.total !== aggregate.usage.total
          ? "Sum actual per-request rawUsage, including Usage received before timeout without a finalized Pi assistant message."
          : "Use explicitly reported raw reasoning_tokens rather than missing reasoning fields on Pi terminal budget-error messages; input/output/total tokens are unchanged."
        : "Keep incomplete primary Usage null; with no observed Usage, observedUsage is null rather than a zero measurement.",
    });
  }
  coverage.push({
    method: record.method, caseId: record.caseId, requests: record.modelRequests,
    observedRequests: aggregate.usageObservedRequests,
    missingRequestNumbers: aggregate.missingRequestNumbers, diagnostics: aggregate.diagnostics,
  });
  return corrected;
});
const generatedAt = new Date().toISOString();
const implementationHashes: Record<string, string> = {};
for (const file of ["scripts/audit-usage.ts", "src/agent/provider-usage.ts"]) {
  implementationHashes[file] = sha256(await readFile(resolve(file)));
}
const audited = {
  ...source,
  records,
  usageAudit: {
    schemaVersion: 1,
    generatedAt,
    source: { file: basename(sourcePath), sha256: sourceSha256 },
    implementationHashes,
    apiReexecution: false,
    accounting: providerUsageAccounting,
    provenance: "Derived offline from the source providerRequests[].rawUsage. The original experiment generatedAt, protocol, and implementationHashes remain unchanged.",
    preserved: "All SQL, EX labels, latency, errors, prompts, request payloads/status/rawUsage, assistant messages, tool traces, skills, case metadata, dataset and protocol are byte-value equivalent after JSON parsing. Only usage, trace.observedUsage/usageComplete/usageObservedRequests/usageAccounting and this top-level audit metadata may differ.",
    changedRecords: changes,
    requestCoverage: coverage,
  },
};
// Prove that the accounting correction does not alter any experiment behavior or raw evidence.
assert.deepEqual(withoutAccounting(audited), withoutAccounting(source));
const metrics = {
  schemaVersion: 1,
  generatedAt: source.generatedAt,
  source: basename(outputPath),
  usageAudit: { generatedAt, sourceSha256, apiReexecution: false },
  groups: ["baseline", "proposed"].flatMap((method) => ["moderate", "challenging"].map((difficulty) => {
    const group = records.filter((record) => record.method === method && record.difficulty === difficulty);
    return {
      method, difficulty, cases: group.length,
      executionAccuracy: average(group.map((record) => record.executionCorrect ? 1 : 0)),
      avgInputTokens: averageNullable(group.map((record) => record.usage.input)),
      avgOutputTokens: averageNullable(group.map((record) => record.usage.output)),
      avgTotalTokens: averageNullable(group.map((record) => record.usage.total)),
      avgLatencyMs: average(group.map((record) => record.latencyMs)),
      p50LatencyMs: percentile(group.map((record) => record.latencyMs), 0.5),
      p95LatencyMs: percentile(group.map((record) => record.latencyMs), 0.95),
      avgToolCalls: average(group.map((record) => record.toolCalls.length)),
    };
  })),
};
await mkdir(dirname(outputPath), { recursive: true });
await mkdir(dirname(metricsPath), { recursive: true });
await writeFile(outputPath, `${JSON.stringify(audited, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
await writeFile(metricsPath, `${JSON.stringify(metrics, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
assert.equal(sha256(await readFile(sourcePath)), sourceSha256, "Original experiment changed during audit.");
console.log(JSON.stringify({ source: basename(sourcePath), sourceSha256, output: basename(outputPath), metrics: metricsPath, changedRecords: changes.length, records: records.length, apiReexecution: false }, null, 2));

function accountingFields(record: AuditRecord) {
  return {
    usage: record.usage,
    observedUsage: record.trace?.observedUsage,
    usageComplete: record.trace?.usageComplete,
    usageObservedRequests: record.trace?.usageObservedRequests,
  };
}

function withoutAccounting(experiment: Experiment): unknown {
  const copy = structuredClone(experiment) as Record<string, unknown>;
  delete copy.usageAudit;
  copy.records = experiment.records.map((record) => {
    const { usage: _usage, trace, ...rest } = record;
    if (!trace) return rest;
    const { observedUsage: _observed, usageComplete: _complete, usageObservedRequests: _count, usageAccounting: _accounting, ...rawTrace } = trace;
    return { ...rest, trace: rawTrace };
  });
  return copy;
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

// Same all-or-null token means, three-decimal means, and nearest-rank latency percentiles as run-benchmark.ts.
function average(values: readonly number[]): number | null {
  return values.length ? Number((values.reduce((sum, value) => sum + value, 0) / values.length).toFixed(3)) : null;
}

function averageNullable(values: readonly TokenUsage["total"][]): number | null {
  const numbers = values.filter((value): value is number => typeof value === "number" && Number.isFinite(value));
  return numbers.length === values.length ? average(numbers) : null;
}

function percentile(values: readonly number[], quantile: number): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.min(sorted.length - 1, Math.ceil(quantile * sorted.length) - 1)]!;
}
