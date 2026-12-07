import assert from "node:assert/strict";
import test from "node:test";
import { resolveBenchmarkManifest } from "../src/evaluation/benchmark-selection.js";
import type { BirdCase } from "../src/evaluation/bird.js";

const task = { id: "fixture", databasePath: "fixture.sqlite", question: "Original question", evidence: "Original evidence", dbId: "db", difficulty: "moderate" } as BirdCase;
test("fixed benchmark selection cannot override prompts, inject references or duplicate identities", () => {
  const selected = resolveBenchmarkManifest({ cases: [{ id: "fixture", question: "Injected question", referenceSql: "SELECT secret" }] }, [task]);
  assert.equal(selected[0]?.question, task.question);
  assert.equal(selected[0]?.evidence, task.evidence);
  assert.equal("referenceSql" in selected[0]!, false);
  assert.equal("databasePath" in selected[0]!, false);
  for (const value of [null, {}, { cases: [] }, { cases: [{ id: "unknown" }] }, { cases: [{ id: "fixture" }, { id: "fixture" }] }]) {
    assert.throws(() => resolveBenchmarkManifest(value, [task]));
  }
  assert.throws(() => resolveBenchmarkManifest({ cases: [{ id: "fixture" }] }, [{ ...task, databasePath: undefined }]));
});
