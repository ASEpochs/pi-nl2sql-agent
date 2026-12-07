import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { DefaultResourceLoader, getAgentDir } from "@earendil-works/pi-coding-agent";
import { buildAdaptivePrompt, buildBaselinePrompt, buildProposedPrompt, nl2sqlSystemPrompt, selectSkillsForQuestion } from "../src/agent/nl2sql-agent.js";
import { retrieveSchema } from "../src/agent/schema-retrieval.js";
import { formatCompactSchema } from "../src/agent/compact-schema.js";
import { projectRoot, skillsDirectory } from "../src/config.js";
import { ReadonlySqliteDatabase } from "../src/database/readonly-sqlite.js";
import { loadBirdMiniDev } from "../src/evaluation/bird.js";

// No credentials or reference SQL are needed. These are character measurements,
// not tokenizer estimates, provider Usage, or an accuracy benchmark.
const artifacts = loadBirdMiniDev();
const manifest = JSON.parse(await readFile(resolve(projectRoot, "benchmarks/bird/selected_cases.json"), "utf8")) as { cases: Array<{ id: string }> };
const loader = new DefaultResourceLoader({ cwd: projectRoot, agentDir: getAgentDir(), additionalSkillPaths: [skillsDirectory], noContextFiles: true, noExtensions: true, noPromptTemplates: true, noThemes: true });
await loader.reload();
const records = manifest.cases.map(({ id }) => {
  const item = artifacts.cases.find((candidate) => candidate.id === id);
  if (!item?.databasePath) throw new Error(`Missing local database for case ${id}.`);
  const database = new ReadonlySqliteDatabase(item.databasePath);
  const schema = database.getSchema();
  const verbose = JSON.stringify({ tables: schema });
  const compact = formatCompactSchema(schema);
  const input = { ...item, databasePath: item.databasePath };
  const selected = retrieveSchema(schema, item.question, item.evidence);
  return {
    caseId: id, dbId: item.dbId, tables: schema.length, columns: schema.reduce((sum, table) => sum + table.columns.length, 0),
    verboseSchemaChars: verbose.length, compactSchemaChars: compact.length,
    baselineFullUserChars: buildBaselinePrompt(input, database, "full").length,
    baselineCompactUserChars: buildBaselinePrompt(input, database, "compact").length,
    proposedUserChars: buildProposedPrompt(input, database, loader.getSkills().skills).length,
    adaptiveUserChars: buildAdaptivePrompt(input, selected, loader.getSkills().skills).length,
    adaptiveTables: selected.length,
    adaptiveColumns: selected.reduce((sum, table) => sum + table.columns.length, 0),
    selectedSkills: selectSkillsForQuestion(input).map((skill) => skill.name).join(","),
  };
});
const mean = (key: keyof typeof records[number]) => records.reduce((sum, record) => sum + Number(record[key]), 0) / records.length;
const summary = {
  cases: records.length, systemPromptChars: nl2sqlSystemPrompt.length,
  meanVerboseSchemaChars: mean("verboseSchemaChars"), meanCompactSchemaChars: mean("compactSchemaChars"),
  schemaCharacterReductionPercent: (1 - mean("compactSchemaChars") / mean("verboseSchemaChars")) * 100,
  meanBaselineFullUserChars: mean("baselineFullUserChars"), meanBaselineCompactUserChars: mean("baselineCompactUserChars"), meanProposedUserChars: mean("proposedUserChars"),
  meanAdaptiveUserChars: mean("adaptiveUserChars"),
};
const output = { measuredAt: new Date().toISOString(), method: "JavaScript string.length, UTF-16 code units. proposedUserChars is the legacy full strategy; adaptiveUserChars measures the current default with retrieved schema, column types and applicable Skill sections. Schema and user prompt only; excludes tool definitions and wire serialization. No token, latency or accuracy inference.", summary, records };
const directory = resolve(projectRoot, "results/validation");
await mkdir(directory, { recursive: true });
await writeFile(resolve(directory, "flash-prompt-sizes.json"), JSON.stringify(output, null, 2) + "\n", "utf8");
const lines = [
  "# Flash 优化：离线提示长度测量", "",
  "单位为 JavaScript UTF-16 字符数；同时列出旧版 full 策略和当前 adaptive 默认策略。adaptive 包含实际召回的表、字段类型和按题加载的 Skill 段落。不含工具定义、消息封装。不能换算成实际 Token，也不能证明准确率或耗时改善。", "",
  `16 题平均 Schema：${summary.meanVerboseSchemaChars.toFixed(1)} → ${summary.meanCompactSchemaChars.toFixed(1)} 字符，减少 ${summary.schemaCharacterReductionPercent.toFixed(2)}%。完整保留表、列、类型、主键、空值约束和外键。`,
  `平均 user prompt：完整 Baseline ${summary.meanBaselineFullUserChars.toFixed(1)}；紧凑 Baseline ${summary.meanBaselineCompactUserChars.toFixed(1)}；Agent full ${summary.meanProposedUserChars.toFixed(1)}；Agent adaptive ${summary.meanAdaptiveUserChars.toFixed(1)}。需要用真实 EX/Usage 判断收益。`, "",
  "| Case | DB | 原 Schema 字符 | 紧凑 Schema 字符 | 紧凑 Baseline user | Agent full | Agent adaptive | 召回表数 |", "|---|---|---:|---:|---:|---:|---:|---:|",
  ...records.map((record) => `| ${record.caseId} | ${record.dbId} | ${record.verboseSchemaChars} | ${record.compactSchemaChars} | ${record.baselineCompactUserChars} | ${record.proposedUserChars} | ${record.adaptiveUserChars} | ${record.adaptiveTables} |`),
];
await writeFile(resolve(directory, "flash-prompt-sizes.md"), lines.join("\n") + "\n", "utf8");
console.log(JSON.stringify(summary, null, 2));
