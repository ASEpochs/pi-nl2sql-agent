import assert from "node:assert/strict";
import test from "node:test";
import { aggregateProviderUsage } from "../src/agent/provider-usage.js";

const raw = (input: number, output: number, cached = 0) => ({
  prompt_tokens: input, completion_tokens: output, total_tokens: input + output,
  prompt_tokens_details: { cached_tokens: cached }, completion_tokens_details: { reasoning_tokens: 0 },
});

test("counts provider Usage received before an assistant message is finalized on timeout", () => {
  // Reproduces BIRD 1481: the seventh request had Usage, but only six messages finalized.
  const requests = [[2039, 38], [2112, 31], [2314, 51], [2402, 302], [2732, 315], [3127, 138], [3405, 8]]
    .map(([input, output]) => ({ rawUsage: raw(input, output) }));
  const aggregate = aggregateProviderUsage(requests);
  assert.equal(aggregate.usageComplete, true);
  assert.equal(aggregate.usageObservedRequests, 7);
  assert.deepEqual(aggregate.usage, { input: 18131, inputUncached: 18131, cacheRead: 0, cacheWrite: 0, output: 883, total: 19014, reasoning: 0 });
});

test("uses cache-inclusive provider input without double counting cache or reasoning", () => {
  const aggregate = aggregateProviderUsage([{ rawUsage: { ...raw(100, 10, 40), prompt_tokens_details: { cached_tokens: 40, cache_write_tokens: 5 }, completion_tokens_details: { reasoning_tokens: 3 } } }]);
  assert.deepEqual(aggregate.usage, { input: 100, inputUncached: 55, cacheRead: 40, cacheWrite: 5, output: 10, total: 110, reasoning: 3 });
});

test("does not treat absent provider Usage as zero and keeps partial observed totals separate", () => {
  const aggregate = aggregateProviderUsage([{ rawUsage: raw(100, 10) }, {}]);
  assert.equal(aggregate.usageComplete, false);
  assert.equal(aggregate.usage.total, null);
  assert.equal(aggregate.observedUsage.total, 110);
  assert.deepEqual(aggregate.missingRequestNumbers, [2]);
  const aborted = aggregateProviderUsage([{}]);
  assert.equal(aborted.usage.total, null);
  assert.equal(aborted.observedUsage.total, null);
});

test("rejects malformed accounting while leaving unreported reasoning missing", () => {
  assert.equal(aggregateProviderUsage([{ rawUsage: { ...raw(100, 10), total_tokens: 999 } }]).usageComplete, false);
  assert.equal(aggregateProviderUsage([{ rawUsage: { ...raw(100, 10), prompt_tokens: -1 } }]).usage.total, null);
  assert.equal(aggregateProviderUsage([{ rawUsage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } }]).usage.reasoning, null);
});
