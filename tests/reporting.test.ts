import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

test("report compares tokens only on complete pairs and exports all method runs", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-nl2sql-report-"));
  try {
    const cases = Array.from({ length: 16 }, (_, index) => ({
      id: String(index), dbId: "fixture", difficulty: index < 8 ? "moderate" : "challenging",
      question: `Question ${index}`, evidence: "fixture evidence",
    }));
    const dataset = { repository: "https://example.com/fixture", revision: "fixture-revision" };
    mkdirSync(join(root, "benchmarks", "bird"), { recursive: true });
    writeFileSync(join(root, "benchmarks", "bird", "selected_cases.json"), JSON.stringify({
      seed: 2026, selection: { moderate: 8, challenging: 8 }, dataset, cases,
    }));
    const records = cases.flatMap((item, index) => ["baseline", "proposed"].map((method) => ({
      ...item, caseId: item.id, method, executionCorrect: true, sql: "SELECT 1", skills: [],
      // This outlier must be excluded with its missing proposed partner.
      usage: index === 15 && method === "proposed" ? { input: null, output: null, total: null }
        : { input: 90, output: 10, total: method === "proposed" ? 200 : index === 15 ? 1000 : 100 },
      latencyMs: (index + 1) * 10, modelRequests: 1, toolCalls: [], thinkingOffVerified: true,
    })));
    writeFileSync(join(root, "fixture.json"), JSON.stringify({
      schemaVersion: 1, generatedAt: "2026-10-22T00:00:00Z", status: "completed", mode: "full",
      seed: 2026, dataset, records,
    }));
    const script = fileURLToPath(new URL("../scripts/generate-report.ts", import.meta.url));
    const command = spawnSync(process.execPath, ["--import", import.meta.resolve("tsx"), script, "--source", "fixture.json"], {
      cwd: root, encoding: "utf8", timeout: 30_000,
    });
    assert.equal(command.status, 0, command.stderr);
    const report = JSON.parse(readFileSync(join(root, "results", "reports", "fixture.json"), "utf8"));
    const challenging = report.comparison.find((item: { difficulty: string }) => item.difficulty === "challenging");
    assert.equal(challenging.pairedTokenCases, 7);
    assert.equal(challenging.totalTokenChangePercent, 1);
    assert.equal(challenging.baselinePairedAvgTotalTokens, 100);
    assert.equal(challenging.proposedPairedAvgTotalTokens, 200);
    const proposed = report.groups.find((item: { method: string; difficulty: string }) => item.method === "proposed" && item.difficulty === "challenging");
    assert.deepEqual(proposed.avgTotalTokens, { average: 200, observations: 7, cases: 8 });
    assert.equal(proposed.p50LatencyMs, 120);
    assert.equal(proposed.p95LatencyMs, 160);
    const csv = readFileSync(join(root, "results", "reports", "fixture.csv"), "utf8");
    assert.equal(csv.split("\n").filter((line) => line.startsWith("case,")).length, 32);
    const saved = JSON.parse(readFileSync(join(root, "fixture.json"), "utf8"));
    mkdirSync(join(root, "results", "predictions"));
    writeFileSync(join(root, "results", "predictions", "full.json"), JSON.stringify(saved));
    writeFileSync(join(root, "results", "predictions", "full-audited.json"), JSON.stringify({
      ...saved, usageAudit: { generatedAt: "2026-10-22T01:00:00Z" },
    }));
    const latest = spawnSync(process.execPath, ["--import", import.meta.resolve("tsx"), script], {
      cwd: root, encoding: "utf8", timeout: 30_000,
    });
    assert.equal(latest.status, 0, latest.stderr);
    assert.match(latest.stdout, /reports for full-audited.json/);
    // A disjoint holdout has its own seed and manifest; it must never be
    // accidentally checked against the historical selected sixteen cases.
    const holdoutCases = cases.slice(0, 2).concat(cases.slice(8, 10)).map((item) => ({ ...item, id: "holdout-" + item.id }));
    const holdoutManifest = join(root, "holdout-selection.json");
    writeFileSync(holdoutManifest, JSON.stringify({ seed: 20261102, selection: { moderate: 2, challenging: 2 }, dataset, cases: holdoutCases }));
    const holdoutRecords = holdoutCases.flatMap((item) => ["baseline", "proposed"].map((method) => ({
      ...records[0], ...item, caseId: item.id, method, usage: { input: 90, output: 10, total: 100 },
    })));
    writeFileSync(join(root, "holdout.json"), JSON.stringify({
      ...saved, seed: 20261102, mode: "smoke", protocol: { selection: "holdout", selectionManifestPath: holdoutManifest, model: "fixture" }, records: holdoutRecords,
    }));
    const holdout = spawnSync(process.execPath, ["--import", import.meta.resolve("tsx"), script, "--source", "holdout.json"], { cwd: root, encoding: "utf8", timeout: 30_000 });
    assert.equal(holdout.status, 0, holdout.stderr);
    const holdoutReport = JSON.parse(readFileSync(join(root, "results", "reports", "holdout.json"), "utf8"));
    assert.equal(holdoutReport.protocol.selection, "holdout");
    assert.equal(holdoutReport.source.usableRecords, 8);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
