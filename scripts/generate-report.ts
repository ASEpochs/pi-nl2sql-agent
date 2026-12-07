import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { parseArgs } from "node:util";
import { BIRD_SELECTION_SEED } from "../src/evaluation/bird.js";

type Method = "baseline" | "proposed";
type Difficulty = "moderate" | "challenging";
type NullableNumber = number | null;

interface TokenUsage {
  readonly input: NullableNumber;
  readonly output: NullableNumber;
  readonly total: NullableNumber;
}

interface ToolTrace {
  readonly name: string;
  readonly durationMs?: number;
  readonly isError: boolean;
}

interface ReportRecord {
  readonly sourceIndex: number;
  readonly method: Method;
  readonly difficulty: Difficulty;
  readonly executionCorrect: boolean | null;
  readonly usage: TokenUsage;
  readonly latencyMs: NullableNumber;
  readonly toolCalls: readonly ToolTrace[] | null;
  readonly caseId: string;
  readonly dbId: string;
  readonly question: string;
  readonly evidence: string;
  readonly sql: string | null;
  readonly skills: readonly string[];
  readonly thinkingOffVerified: boolean | null;
  readonly modelRequests: NullableNumber;
  readonly error?: string;
  readonly evaluationError?: string;
}

interface InputFile {
  readonly protocol?: unknown;
  readonly schemaVersion?: unknown;
  readonly generatedAt?: unknown;
  readonly status?: unknown;
  readonly mode?: unknown;
  readonly seed?: unknown;
  readonly dataset?: unknown;
  readonly failure?: unknown;
  readonly records: unknown[];
}

interface ExpectedCase {
  readonly id: string;
  readonly dbId: string;
  readonly difficulty: Difficulty;
  readonly question: string;
  readonly evidence: string;
}

interface SelectionManifest {
  readonly seed: number;
  readonly repository: string;
  readonly revision: string;
  readonly cases: readonly ExpectedCase[];
}

interface Metric {
  readonly average: NullableNumber;
  readonly observations: number;
  readonly cases: number;
}

interface GroupSummary {
  readonly method: Method;
  readonly difficulty: Difficulty;
  readonly cases: number;
  readonly executionAccuracy: Metric;
  readonly avgInputTokens: Metric;
  readonly avgOutputTokens: Metric;
  readonly avgTotalTokens: Metric;
  readonly avgLatencyMs: Metric;
  readonly p50LatencyMs: NullableNumber;
  readonly p95LatencyMs: NullableNumber;
  readonly avgToolCalls: Metric;
  readonly avgModelRequests: Metric;
}

interface NumericDelta {
  readonly baseline: NullableNumber;
  readonly proposed: NullableNumber;
  readonly absolute: NullableNumber;
  readonly relativePercent: NullableNumber;
}

interface CasePair {
  readonly key: string;
  readonly caseId: string;
  readonly dbId: string;
  readonly difficulty: Difficulty;
  readonly question: string;
  readonly evidence: string;
  readonly baseline: ReportRecord;
  readonly proposed: ReportRecord;
  readonly dataMismatch: boolean;
}

interface CaseAnalysis {
  readonly caseId: string;
  readonly dbId: string;
  readonly difficulty: Difficulty;
  readonly question: string;
  readonly evidence: string;
  readonly baseline: ReportRecord;
  readonly proposed: ReportRecord;
  readonly delta: {
    readonly executionAccuracyPoints: NullableNumber;
    readonly inputTokens: NumericDelta;
    readonly outputTokens: NumericDelta;
    readonly totalTokens: NumericDelta;
    readonly latencyMs: NumericDelta;
    readonly toolCalls: NumericDelta;
  };
  readonly dataMismatch: boolean;
}

const predictionsDirectory = resolve("results", "predictions");
const reportsDirectory = resolve("results", "reports");
const { values } = parseArgs({ options: { source: { type: "string" }, manifest: { type: "string" } } });
const sourcePath = values.source ? resolve(values.source) : await findLatestCompletedPredictionFile(predictionsDirectory);
const sourceFile = basename(sourcePath);
const parsed = parseInput(await readFile(sourcePath, "utf8"), sourceFile);
const protocolManifest = isObject(parsed.protocol) ? nonEmptyString(parsed.protocol.selectionManifestPath) : null;
const manifest = await loadSelectionManifest(values.manifest ?? protocolManifest ?? undefined);
validatePrediction(parsed, manifest, sourceFile);
const normalised = normaliseRecords(parsed.records);
const records = normalised.records;

if (records.length === 0) {
  throw new Error(`Prediction file ${sourceFile} has no usable baseline or proposed benchmark records.`);
}

const groups = (["baseline", "proposed"] as const).flatMap((method) =>
  (["moderate", "challenging"] as const).map((difficulty) =>
    summary(records.filter((record) => record.method === method && record.difficulty === difficulty), method, difficulty),
  ),
);
const comparison = (["moderate", "challenging"] as const).map((difficulty) => {
  const baseline = groups.find((item) => item.method === "baseline" && item.difficulty === difficulty)!;
  const proposed = groups.find((item) => item.method === "proposed" && item.difficulty === difficulty)!;
  const tokenPairs = records.filter((item) => item.method === "baseline" && item.difficulty === difficulty)
    .map((item) => ({ baseline: item, proposed: records.find((other) => other.method === "proposed" && pairKey(other) === pairKey(item)) }))
    .filter((pair) => pair.baseline.usage.total !== null && pair.proposed?.usage.total != null);
  const baselinePairedTokens = metric(tokenPairs.map((pair) => pair.baseline.usage.total));
  const proposedPairedTokens = metric(tokenPairs.map((pair) => pair.proposed!.usage.total));
  return {
    difficulty,
    executionAccuracyPointDelta: difference(proposed.executionAccuracy.average, baseline.executionAccuracy.average),
    totalTokenChangePercent: relativeChange(proposedPairedTokens.average, baselinePairedTokens.average),
    pairedTokenCases: tokenPairs.length,
    baselinePairedAvgTotalTokens: baselinePairedTokens.average,
    proposedPairedAvgTotalTokens: proposedPairedTokens.average,
    baselineCases: baseline.cases,
    proposedCases: proposed.cases,
    baselineTokenObservations: baseline.avgTotalTokens.observations,
    proposedTokenObservations: proposed.avgTotalTokens.observations,
  };
});
const caseAnalyses = selectCaseAnalyses(records, 3);

const report = {
  schemaVersion: 2,
  protocol: parsed.protocol ?? null,
  generatedAt: new Date().toISOString(),
  source: {
    file: sourceFile,
    benchmarkGeneratedAt: stringOrNull(parsed.generatedAt),
    usableRecords: records.length,
    ignoredRecords: normalised.ignoredRecords,
  },
  groups,
  comparison,
  caseAnalyses,
};

await mkdir(reportsDirectory, { recursive: true });
const label = sourceFile.replace(/\.json$/i, "");
await writeFile(resolve(reportsDirectory, `${label}.md`), `${toMarkdown(report)}\n`, "utf8");
await writeFile(resolve(reportsDirectory, `${label}.json`), `${JSON.stringify(report, null, 2)}\n`, "utf8");
await writeFile(resolve(reportsDirectory, `${label}.csv`), toCsv(groups, records), "utf8");
console.log(`Wrote Markdown, JSON, and CSV reports for ${sourceFile}.`);

async function findLatestCompletedPredictionFile(directory: string): Promise<string> {
  let files: string[];
  try {
    files = (await readdir(directory)).filter((file) => file.toLowerCase().endsWith(".json"));
  } catch (error) {
    const detail = error instanceof Error ? ` (${error.message})` : "";
    throw new Error(`No prediction directory exists at ${directory}. Run benchmark:smoke or benchmark first.${detail}`);
  }
  const completed: { file: string; generatedAt: number; auditTime: number }[] = [];
  for (const file of files) {
    try {
      const candidate = JSON.parse(await readFile(resolve(directory, file), "utf8")) as unknown;
      if (isObject(candidate) && candidate.status === "completed") {
        completed.push({
          file,
          generatedAt: Date.parse(stringOrEmpty(candidate.generatedAt)) || 0,
          auditTime: isObject(candidate.usageAudit) ? Date.parse(stringOrEmpty(candidate.usageAudit.generatedAt)) || 0 : 0,
        });
      }
    } catch {
      // A benchmark may be rewriting its running artifact while we scan.
    }
  }
  if (completed.length === 0) {
    throw new Error(`No completed benchmark prediction JSON files exist in ${directory}. Wait for a benchmark to finish or pass --source.`);
  }
  completed.sort((left, right) => right.generatedAt - left.generatedAt || right.auditTime - left.auditTime || right.file.localeCompare(left.file));
  return resolve(directory, completed[0]!.file);
}

function parseInput(source: string, sourceFile: string): InputFile {
  let parsed: unknown;
  try {
    parsed = JSON.parse(source) as unknown;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Could not parse prediction file ${sourceFile}: ${detail}`);
  }
  if (!isObject(parsed) || !Array.isArray(parsed.records)) {
    throw new Error(`Prediction file ${sourceFile} must contain a records array.`);
  }
  return {
    protocol: parsed.protocol,
    schemaVersion: parsed.schemaVersion,
    generatedAt: parsed.generatedAt,
    status: parsed.status,
    mode: parsed.mode,
    seed: parsed.seed,
    dataset: parsed.dataset,
    failure: parsed.failure,
    records: parsed.records,
  };
}

async function loadSelectionManifest(manifestPath?: string): Promise<SelectionManifest> {
  const path = manifestPath ? resolve(manifestPath) : resolve("benchmarks", "bird", "selected_cases.json");
  const source = JSON.parse(await readFile(path, "utf8")) as unknown;
  if (!isObject(source) || !isObject(source.selection) || !isObject(source.dataset) || !Array.isArray(source.cases)) {
    throw new Error(`Invalid BIRD selection manifest: ${path}.`);
  }
  const moderate = source.selection.moderate;
  const challenging = source.selection.challenging;
  if (typeof source.seed !== "number" || !Number.isSafeInteger(source.seed) || source.seed < 0 ||
      !Number.isInteger(moderate) || !Number.isInteger(challenging) || Number(moderate) < 0 || Number(challenging) < 0 ||
      source.cases.length === 0 || source.cases.length !== Number(moderate) + Number(challenging)) {
    throw new Error(`BIRD selection manifest has invalid seed or case counts: ${path}.`);
  }
  const repository = nonEmptyString(source.dataset.repository);
  const revision = nonEmptyString(source.dataset.revision);
  if (!repository || !revision) throw new Error(`BIRD selection manifest lacks dataset identity: ${path}.`);
  const cases: ExpectedCase[] = [];
  const ids = new Set<string>();
  for (const value of source.cases) {
    if (!isObject(value)) throw new Error(`Invalid BIRD case in selection manifest: ${path}.`);
    const id = nonEmptyString(value.id);
    const dbId = nonEmptyString(value.dbId);
    const difficulty = value.difficulty;
    if (!id || !dbId || (difficulty !== "moderate" && difficulty !== "challenging") ||
      typeof value.question !== "string" || typeof value.evidence !== "string" || ids.has(id)) {
      throw new Error(`Invalid or duplicate BIRD case in selection manifest: ${path}.`);
    }
    ids.add(id);
    cases.push({ id, dbId, difficulty, question: value.question, evidence: value.evidence });
  }
  if (cases.filter((item) => item.difficulty === "moderate").length !== moderate ||
      cases.filter((item) => item.difficulty === "challenging").length !== challenging) {
    throw new Error(`BIRD selection manifest has incorrect difficulty counts: ${path}.`);
  }
  return { seed: source.seed as number, repository, revision, cases };
}

function validatePrediction(input: InputFile, selection: SelectionManifest, sourceFile: string): void {
  if (input.schemaVersion !== 1 || input.status !== "completed" || (input.mode !== "smoke" && input.mode !== "full")) {
    throw new Error(`${sourceFile} must be a completed smoke or full benchmark artifact (schemaVersion 1).`);
  }
  if (typeof input.generatedAt !== "string" || !Number.isFinite(Date.parse(input.generatedAt))) {
    throw new Error(`${sourceFile} has no valid benchmark timestamp.`);
  }
  if (input.seed !== selection.seed || !isObject(input.dataset) ||
      input.dataset.repository !== selection.repository || input.dataset.revision !== selection.revision || input.failure) {
    throw new Error(`${sourceFile} does not match the selected BIRD dataset, seed, or successful benchmark status.`);
  }
  const expectedCases = input.mode === "smoke"
    ? [
      ...selection.cases.filter((item) => item.difficulty === "moderate").slice(0, 2),
      ...selection.cases.filter((item) => item.difficulty === "challenging").slice(0, 2),
    ]
    : selection.cases;
  const expectedCount = expectedCases.length * 2;
  if (input.records.length !== expectedCount) {
    throw new Error(`${sourceFile} has ${input.records.length} runs; a completed ${input.mode} benchmark needs ${expectedCount}.`);
  }
  const byId = new Map(expectedCases.map((item) => [item.id, item]));
  const seen = new Set<string>();
  for (const value of input.records) {
    if (!isObject(value) || (value.method !== "baseline" && value.method !== "proposed")) {
      throw new Error(`${sourceFile} contains a malformed method run.`);
    }
    const item = byId.get(stringOrEmpty(value.caseId));
    if (!item || value.dbId !== item.dbId || value.difficulty !== item.difficulty ||
        value.question !== item.question || value.evidence !== item.evidence || typeof value.executionCorrect !== "boolean") {
      throw new Error(`${sourceFile} contains a run outside the expected BIRD case set or with inconsistent case data.`);
    }
    const key = `${item.id}\u0000${value.method}`;
    if (seen.has(key)) throw new Error(`${sourceFile} contains a duplicate ${value.method} run for case ${item.id}.`);
    seen.add(key);
  }
  if (seen.size !== expectedCount) throw new Error(`${sourceFile} is missing a baseline/proposed case pair.`);
}

function normaliseRecords(values: unknown[]): { records: ReportRecord[]; ignoredRecords: number } {
  const records: ReportRecord[] = [];
  let ignoredRecords = 0;
  values.forEach((value, sourceIndex) => {
    const record = normaliseRecord(value, sourceIndex);
    if (record) records.push(record);
    else ignoredRecords += 1;
  });
  return { records, ignoredRecords };
}

function normaliseRecord(value: unknown, sourceIndex: number): ReportRecord | null {
  if (!isObject(value)) return null;
  const method = value.method === "baseline" || value.method === "proposed" ? value.method : null;
  const difficulty = value.difficulty === "moderate" || value.difficulty === "challenging" ? value.difficulty : null;
  const caseId = nonEmptyString(value.caseId);
  const dbId = nonEmptyString(value.dbId);
  if (!method || !difficulty || !caseId || !dbId) return null;

  const usage = isObject(value.usage) ? value.usage : {};
  return {
    sourceIndex,
    method,
    difficulty,
    executionCorrect: typeof value.executionCorrect === "boolean" ? value.executionCorrect : null,
    usage: {
      input: finiteNumberOrNull(usage.input),
      output: finiteNumberOrNull(usage.output),
      total: finiteNumberOrNull(usage.total),
    },
    latencyMs: finiteNumberOrNull(value.latencyMs),
    toolCalls: Array.isArray(value.toolCalls) ? value.toolCalls.map(normaliseToolTrace).filter(isPresent) : null,
    caseId,
    dbId,
    question: redact(stringOrEmpty(value.question)),
    evidence: redact(stringOrEmpty(value.evidence)),
    sql: nonEmptyString(value.sql) ? redact(nonEmptyString(value.sql)!) : null,
    skills: Array.isArray(value.skills)
      ? value.skills.map((skill) => nonEmptyString(skill)).filter(isPresent).map(redact)
      : [],
    thinkingOffVerified: typeof value.thinkingOffVerified === "boolean" ? value.thinkingOffVerified : null,
    modelRequests: finiteNumberOrNull(value.modelRequests),
    ...(nonEmptyString(value.error) ? { error: redact(nonEmptyString(value.error)!) } : {}),
    ...(nonEmptyString(value.evaluationError) ? { evaluationError: redact(nonEmptyString(value.evaluationError)!) } : {}),
  };
}

function normaliseToolTrace(value: unknown): ToolTrace | null {
  if (!isObject(value)) return null;
  const name = nonEmptyString(value.name);
  if (!name) return null;
  const durationMs = finiteNumberOrNull(value.durationMs);
  return { name: redact(name), isError: value.isError === true, ...(durationMs === null ? {} : { durationMs }) };
}

function summary(records: readonly ReportRecord[], method: Method, difficulty: Difficulty): GroupSummary {
  return {
    method,
    difficulty,
    cases: records.length,
    executionAccuracy: metric(records.map((record) => record.executionCorrect === null ? null : record.executionCorrect ? 1 : 0)),
    avgInputTokens: metric(records.map((record) => record.usage.input)),
    avgOutputTokens: metric(records.map((record) => record.usage.output)),
    avgTotalTokens: metric(records.map((record) => record.usage.total)),
    avgLatencyMs: metric(records.map((record) => record.latencyMs)),
    p50LatencyMs: percentile(records.map((record) => record.latencyMs), 0.5),
    p95LatencyMs: percentile(records.map((record) => record.latencyMs), 0.95),
    avgToolCalls: metric(records.map(toolCount)),
    avgModelRequests: metric(records.map((record) => record.modelRequests)),
  };
}

function metric(values: readonly NullableNumber[]): Metric {
  const observed = values.filter((value): value is number => typeof value === "number" && Number.isFinite(value));
  return {
    average: observed.length ? rounded(observed.reduce((sum, value) => sum + value, 0) / observed.length) : null,
    observations: observed.length,
    cases: values.length,
  };
}

function percentile(values: readonly NullableNumber[], quantile: number): NullableNumber {
  const observed = values.filter((value): value is number => value !== null).sort((a, b) => a - b);
  return observed.length ? observed[Math.ceil(quantile * observed.length) - 1]! : null;
}

function selectCaseAnalyses(records: readonly ReportRecord[], maximum: number): CaseAnalysis[] {
  const grouped = new Map<string, { baseline?: ReportRecord; proposed?: ReportRecord }>();
  for (const record of records) {
    const key = pairKey(record);
    const current = grouped.get(key) ?? {};
    // A prediction artifact normally has one run per method. For a malformed
    // artifact with duplicates, the last stored run is the one reported.
    current[record.method] = record;
    grouped.set(key, current);
  }
  const pairs: CasePair[] = [];
  for (const [key, pair] of grouped) {
    if (!pair.baseline || !pair.proposed) continue;
    const baseline = pair.baseline;
    const proposed = pair.proposed;
    pairs.push({
      key,
      caseId: baseline.caseId,
      dbId: baseline.dbId,
      difficulty: baseline.difficulty,
      question: baseline.question || proposed.question,
      evidence: baseline.evidence || proposed.evidence,
      baseline,
      proposed,
      dataMismatch: baseline.question !== proposed.question || baseline.evidence !== proposed.evidence,
    });
  }

  return pairs
    .sort(compareCasePairs)
    .slice(0, maximum)
    .map(toCaseAnalysis);
}

function pairKey(record: ReportRecord): string {
  return [record.caseId, record.dbId, record.difficulty].join("\u0000");
}

function compareCasePairs(left: CasePair, right: CasePair): number {
  const difficultyOrder = Number(right.difficulty === "challenging") - Number(left.difficulty === "challenging");
  if (difficultyOrder !== 0) return difficultyOrder;
  const outcomeOrder = outcomeRank(left) - outcomeRank(right);
  if (outcomeOrder !== 0) return outcomeOrder;
  const toolOrder = (toolCount(right.proposed) ?? -1) - (toolCount(left.proposed) ?? -1);
  if (toolOrder !== 0) return toolOrder;
  return left.key.localeCompare(right.key);
}

function outcomeRank(pair: CasePair): number {
  if (pair.baseline.executionCorrect === false && pair.proposed.executionCorrect === true) return 0;
  if (pair.baseline.executionCorrect !== pair.proposed.executionCorrect) return 1;
  return 2;
}

function toCaseAnalysis(pair: CasePair): CaseAnalysis {
  const baselineEx = booleanAsNumber(pair.baseline.executionCorrect);
  const proposedEx = booleanAsNumber(pair.proposed.executionCorrect);
  return {
    caseId: pair.caseId,
    dbId: pair.dbId,
    difficulty: pair.difficulty,
    question: pair.question,
    evidence: pair.evidence,
    baseline: pair.baseline,
    proposed: pair.proposed,
    delta: {
      executionAccuracyPoints: difference(proposedEx, baselineEx),
      inputTokens: numericDelta(pair.baseline.usage.input, pair.proposed.usage.input),
      outputTokens: numericDelta(pair.baseline.usage.output, pair.proposed.usage.output),
      totalTokens: numericDelta(pair.baseline.usage.total, pair.proposed.usage.total),
      latencyMs: numericDelta(pair.baseline.latencyMs, pair.proposed.latencyMs),
      toolCalls: numericDelta(toolCount(pair.baseline), toolCount(pair.proposed)),
    },
    dataMismatch: pair.dataMismatch,
  };
}

function toMarkdown(report: {
  protocol?: unknown;
  source: { file: string; benchmarkGeneratedAt: string | null; usableRecords: number; ignoredRecords: number };
  groups: readonly GroupSummary[];
  comparison: readonly {
    difficulty: Difficulty;
    executionAccuracyPointDelta: NullableNumber;
    totalTokenChangePercent: NullableNumber;
    pairedTokenCases: number;
    baselinePairedAvgTotalTokens: NullableNumber;
    proposedPairedAvgTotalTokens: NullableNumber;
    baselineCases: number;
    proposedCases: number;
    baselineTokenObservations: number;
    proposedTokenObservations: number;
  }[];
  caseAnalyses: readonly CaseAnalysis[];
}): string {
  const lines = [
    "# Pi-NL2SQL-Agent 实验报告",
    "",
    `数据来源文件：\`${report.source.file}\`。基准运行时间：${showText(report.source.benchmarkGeneratedAt)}。`,
    ...(isObject(report.protocol) ? [`实验配置：模型 ${showText(stringOrNull(report.protocol.model))}；服务商 ${showText(stringOrNull(report.protocol.provider))}；Baseline Schema ${showText(stringOrNull(report.protocol.baselineSchema))}；题集 ${showText(stringOrNull(report.protocol.selection))}。`] : []),
    `本报告使用 ${report.source.usableRecords} 条可用运行记录；忽略 ${report.source.ignoredRecords} 条缺少方法、难度、caseId 或 dbId 的记录。`,
    "只报告保存的预测 SQL 和运行记录；不会读取或输出 BIRD Gold SQL、参考结果、原始模型回复或 API 密钥。",
    "",
    "## 汇总",
    "",
    "| Method | Difficulty | Cases | EX (%) | Avg. Input Tokens | Avg. Output Tokens | Avg. Total Tokens | Avg. Latency (ms) | P50 / P95 (ms) | Avg. Tool Calls |",
    "|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|",
    ...report.groups.map((item) => `| ${item.method} | ${item.difficulty} | ${item.cases} | ${formatPercentMetric(item.executionAccuracy)} | ${formatMetric(item.avgInputTokens)} | ${formatMetric(item.avgOutputTokens)} | ${formatMetric(item.avgTotalTokens)} | ${formatMetric(item.avgLatencyMs)} | ${show(item.p50LatencyMs)} / ${show(item.p95LatencyMs)} | ${formatMetric(item.avgToolCalls)} |`),
    "",
    "平均值只基于实际记录的数值。每个值后的 `(observed/cases)` 表示可用测量数，缺失值不会被估算。Token 缺失时，该行不是全组 Token 均值；metrics JSON 对这种全组均值保留 null。P50/P95 使用 nearest-rank。CSV 包含全部方法运行的逐题数据。",
    "",
    "## 对比",
    "",
    ...report.comparison.map((item) => `${item.difficulty}: Proposed 相对 Baseline 的 EX 变化 ${formatPercentagePointDelta(item.executionAccuracyPointDelta)}；仅在双方 Usage 完整的相同 ${item.pairedTokenCases} 题上，总 Token 变化 ${formatRelativePercent(item.totalTokenChangePercent)}（配对均值 ${show(item.baselinePairedAvgTotalTokens)} → ${show(item.proposedPairedAvgTotalTokens)}）。全组完整 Usage：Baseline ${item.baselineTokenObservations}/${item.baselineCases}，Proposed ${item.proposedTokenObservations}/${item.proposedCases}；缺失部分不参与成本比较。`),
    "",
    "## 配对案例",
    "",
  ];

  if (report.caseAnalyses.length === 0) {
    lines.push("当前预测文件没有同一 caseId、dbId 和 difficulty 下同时存在 Baseline 与 Proposed 的记录，因此不生成案例比较。");
  } else {
    lines.push("以下案例仅从同一预测文件的实际 Baseline/Proposed 配对记录中确定性选取，优先 Challenging，再优先 EX 结果发生变化的案例。");
    for (const [index, item] of report.caseAnalyses.entries()) {
      lines.push("", `### 案例 ${index + 1}: ${escapeMarkdown(item.caseId)} (${item.difficulty}, ${escapeMarkdown(item.dbId)})`, "");
      lines.push(`**Question**: ${escapeMarkdown(item.question || "N/A")}`, "", `**Evidence**: ${escapeMarkdown(item.evidence || "N/A")}`, "");
      if (item.dataMismatch) {
        lines.push("Baseline 与 Proposed 记录中的 Question 或 Evidence 不完全一致；下方显示 Baseline 中保存的字段，并保留该数据质量标记。", "");
      }
      lines.push("| Method | EX | Input Tokens | Output Tokens | Total Tokens | Latency (ms) | Tool Calls | Tools |", "|---|---:|---:|---:|---:|---:|---:|---|");
      lines.push(caseTableRow("Baseline", item.baseline), caseTableRow("Proposed", item.proposed), "");
      lines.push("**Baseline SQL**", "", sqlBlock(item.baseline.sql), "", "**Proposed SQL**", "", sqlBlock(item.proposed.sql), "");
      lines.push("**Recorded delta (Proposed - Baseline)**", "");
      lines.push(`- EX: ${formatCaseEx(item.baseline.executionCorrect)} -> ${formatCaseEx(item.proposed.executionCorrect)}; ${formatPercentagePointDelta(item.delta.executionAccuracyPoints)}.`);
      lines.push(`- Tokens: input ${formatDelta(item.delta.inputTokens)}, output ${formatDelta(item.delta.outputTokens)}, total ${formatDelta(item.delta.totalTokens)}.`);
      lines.push(`- Latency: ${formatDelta(item.delta.latencyMs)}; tool calls: ${formatDelta(item.delta.toolCalls)}.`);
      lines.push(`- Proposed skills recorded: ${item.proposed.skills.length ? item.proposed.skills.map(escapeMarkdown).join(", ") : "none"}; thinking-off verification: ${formatBoolean(item.proposed.thinkingOffVerified)}.`);
      const errors = [
        item.baseline.error ? `Baseline run error: ${item.baseline.error}` : "",
        item.baseline.evaluationError ? `Baseline evaluation error: ${item.baseline.evaluationError}` : "",
        item.proposed.error ? `Proposed run error: ${item.proposed.error}` : "",
        item.proposed.evaluationError ? `Proposed evaluation error: ${item.proposed.evaluationError}` : "",
      ].filter(Boolean);
      if (errors.length) lines.push(`- Recorded errors: ${errors.map(escapeMarkdown).join(" | ")}.`);
      lines.push("- 以上为记录值的差异描述，不对差异原因作未验证的因果归因。");
    }
  }
  return lines.join("\n");
}

function caseTableRow(label: string, record: ReportRecord): string {
  return `| ${label} | ${formatCaseEx(record.executionCorrect)} | ${show(record.usage.input)} | ${show(record.usage.output)} | ${show(record.usage.total)} | ${show(record.latencyMs)} | ${show(toolCount(record))} | ${escapeTable(formatTools(record.toolCalls))} |`;
}

function sqlBlock(sql: string | null): string {
  return sql ? `\`\`\`sql\n${sql.replace(/```/g, "`` `")}\n\`\`\`` : "N/A";
}

function toCsv(groups: readonly GroupSummary[], records: readonly ReportRecord[]): string {
  const header = [
    "RowType", "Method", "Difficulty", "CaseId", "DbId", "Question", "Evidence", "SQL", "EX",
    "InputTokens", "OutputTokens", "TotalTokens", "LatencyMs", "ToolCalls", "Tools", "Skills",
    "ThinkingOffVerified", "ModelRequests", "Error", "EvaluationError", "Cases", "EXObservations",
    "AvgEX", "AvgInputTokens", "InputTokenObservations", "AvgOutputTokens", "OutputTokenObservations",
    "AvgTotalTokens", "TotalTokenObservations", "AvgLatencyMs", "LatencyObservations", "AvgToolCalls",
  ];
  const rows: unknown[][] = [header];
  for (const group of groups) {
    rows.push([
      "aggregate", group.method, group.difficulty, "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "",
      group.cases, group.executionAccuracy.observations, group.executionAccuracy.average,
      group.avgInputTokens.average, group.avgInputTokens.observations,
      group.avgOutputTokens.average, group.avgOutputTokens.observations,
      group.avgTotalTokens.average, group.avgTotalTokens.observations,
      group.avgLatencyMs.average, group.avgLatencyMs.observations, group.avgToolCalls.average,
    ]);
  }
  for (const record of records) {
      rows.push([
        "case", record.method, record.difficulty, record.caseId, record.dbId, record.question, record.evidence, record.sql ?? "",
        record.executionCorrect === null ? "" : record.executionCorrect ? 1 : 0,
        record.usage.input, record.usage.output, record.usage.total, record.latencyMs, toolCount(record),
        formatTools(record.toolCalls), record.skills.join("; "), record.thinkingOffVerified === null ? "" : record.thinkingOffVerified,
        record.modelRequests, record.error ?? "", record.evaluationError ?? "", "", "", "", "", "", "", "", "", "", "", "", "",
      ]);
  }
  return `${rows.map((row) => row.map(csvCell).join(",")).join("\n")}\n`;
}

function numericDelta(baseline: NullableNumber, proposed: NullableNumber): NumericDelta {
  const absolute = difference(proposed, baseline);
  return {
    baseline,
    proposed,
    absolute,
    relativePercent: absolute === null || baseline === null || baseline === 0 ? null : rounded((absolute / baseline) * 100),
  };
}

function difference(left: NullableNumber, right: NullableNumber): NullableNumber {
  return left === null || right === null ? null : rounded(left - right);
}

function relativeChange(left: NullableNumber, right: NullableNumber): NullableNumber {
  return left === null || right === null || right === 0 ? null : (left - right) / right;
}

function rounded(value: number): number {
  return Number(value.toFixed(3));
}

function formatMetric(value: Metric): string {
  return `${show(value.average)} (${value.observations}/${value.cases})`;
}

function formatPercentMetric(value: Metric): string {
  return `${value.average === null ? "N/A" : `${(value.average * 100).toFixed(1)}%`} (${value.observations}/${value.cases})`;
}

function formatPercentagePointDelta(value: NullableNumber): string {
  return value === null ? "N/A" : `${value >= 0 ? "+" : ""}${(value * 100).toFixed(1)} pp`;
}

function formatRelativePercent(value: NullableNumber): string {
  return value === null ? "N/A" : `${value >= 0 ? "+" : ""}${(value * 100).toFixed(1)}%`;
}

function formatDelta(value: NumericDelta): string {
  if (value.absolute === null) return `N/A (Baseline ${show(value.baseline)}, Proposed ${show(value.proposed)})`;
  const relative = value.relativePercent === null ? (value.baseline === 0 ? ", relative N/A (Baseline is zero)" : "") : `, ${value.relativePercent >= 0 ? "+" : ""}${value.relativePercent.toFixed(1)}%`;
  return `${value.absolute >= 0 ? "+" : ""}${show(value.absolute)} (Baseline ${show(value.baseline)}, Proposed ${show(value.proposed)}${relative})`;
}

function formatCaseEx(value: boolean | null): string {
  return value === null ? "N/A" : value ? "1" : "0";
}

function toolCount(record: ReportRecord): NullableNumber {
  return record.toolCalls === null ? null : record.toolCalls.length;
}

function formatTools(tools: readonly ToolTrace[] | null): string {
  if (tools === null) return "N/A";
  if (tools.length === 0) return "none";
  const counts = new Map<string, { count: number; errors: number }>();
  for (const tool of tools) {
    const current = counts.get(tool.name) ?? { count: 0, errors: 0 };
    current.count += 1;
    if (tool.isError) current.errors += 1;
    counts.set(tool.name, current);
  }
  return [...counts.entries()]
    .map(([name, value]) => `${name} x${value.count}${value.errors ? ` (${value.errors} error)` : ""}`)
    .join("; ");
}

function formatBoolean(value: boolean | null): string {
  return value === null ? "N/A" : value ? "true" : "false";
}

function show(value: NullableNumber): string {
  return value === null ? "N/A" : String(value);
}

function showText(value: string | null): string {
  return value ? escapeMarkdown(value) : "N/A";
}

function csvCell(value: unknown): string {
  const text = value === null || value === undefined ? "" : redact(String(value));
  return /[\",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function escapeMarkdown(value: string): string {
  return redact(value).replace(/\|/g, "\\|");
}

function escapeTable(value: string): string {
  return escapeMarkdown(value).replace(/\r?\n/g, "<br>");
}

function booleanAsNumber(value: boolean | null): NullableNumber {
  return value === null ? null : value ? 1 : 0;
}

function redact(value: string): string {
  return value
    .replace(/sk-[A-Za-z0-9_-]{12,}/g, "<redacted-api-key>")
    .replace(/(SILICONFLOW_API_KEY\s*[=:]\s*)[^\s,;]+/gi, "$1<redacted-api-key>");
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function stringOrEmpty(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function stringOrNull(value: unknown): string | null {
  return nonEmptyString(value) ? redact(nonEmptyString(value)!) : null;
}

function nonEmptyString(value: unknown): string | null {
  const text = stringOrEmpty(value).trim();
  return text || null;
}

function finiteNumberOrNull(value: unknown): NullableNumber {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function isPresent<T>(value: T | null): value is T {
  return value !== null;
}
