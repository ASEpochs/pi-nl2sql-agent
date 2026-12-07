import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';

const root = 'results/validation/skill-optimization-20261113';
const readRun = name => {
  const dir = `${root}/${name}/predictions`;
  const files = readdirSync(dir).filter(file => file.endsWith('.json'));
  assert.equal(files.length, 1, `Expected one preserved batch for ${name}`);
  const path = `${dir}/${files[0]}`;
  return { path, data: JSON.parse(readFileSync(path, 'utf8')) };
};
const main = readRun('final50');
assert.equal(main.data.status, 'completed', 'Do not report an incomplete batch as completed');
const manifestPath = 'results/selections/skills-optimization-20261113-eval50.json';
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
const frozen = JSON.parse(readFileSync(`${root}/frozen-protocol.json`, 'utf8'));
assert.equal(createHash('sha256').update(readFileSync(manifestPath)).digest('hex'), frozen.evaluationSha256);
assert.equal(main.data.records.length, 100);
const methods = ['baseline', 'proposed'];
const pairs = manifest.cases.map(item => {
  const pair = { ...item };
  for (const method of methods) {
    const records = main.data.records.filter(record => record.caseId === item.id && record.method === method);
    assert.equal(records.length, 1, `Each case must have exactly one ${method} run`);
    pair[method] = records[0];
  }
  return pair;
});
const channelFailure = record => record.trace?.providerRequests?.some(req => req.httpStatus >= 400)
  || /terminated|fetch failed|ECONN|ENOTFOUND|socket|network|provider.*timed out|case timed out|request.*(?:timeout|timed out)/i.test(record.error || '');
const usageComplete = record => Number.isFinite(record.usage?.total) && record.trace?.usageComplete !== false;
const mean = values => values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
const median = values => {
  const a = [...values].sort((a, b) => a-b);
  return a.length ? (a[Math.floor((a.length-1)/2)] + a[Math.ceil((a.length-1)/2)]) / 2 : null;
};
function summarize(group) {
  const tokenPairs = group.filter(pair => methods.every(method => usageComplete(pair[method])));
  const exPairs = group.filter(pair => methods.every(method => !channelFailure(pair[method])));
  const output = { tasks: group.length, exPairs: exPairs.length, tokenPairs: tokenPairs.length };
  for (const method of methods) {
    const runs = group.map(pair => pair[method]);
    const assessed = runs.filter(record => !channelFailure(record));
    output[method] = { requested: runs.length, assessed: assessed.length,
      exCorrect: assessed.filter(record => record.executionCorrect).length,
      exRate: assessed.length ? assessed.filter(record => record.executionCorrect).length/assessed.length : null,
      pairedExCorrect: exPairs.filter(pair => pair[method].executionCorrect).length,
      channelFailures: runs.filter(channelFailure).map(record => record.caseId),
      missingUsage: runs.filter(record => !usageComplete(record)).map(record => record.caseId),
      totalTokens: runs.every(usageComplete) ? runs.reduce((sum, record) => sum + record.usage.total, 0) : null,
      pairedTokens: tokenPairs.reduce((sum, pair) => sum + pair[method].usage.total, 0),
      meanWallMs: mean(assessed.map(record => record.wallMs)), medianWallMs: median(assessed.map(record => record.wallMs)),
      pairedMeanWallMs: mean(exPairs.map(pair => pair[method].wallMs)), pairedMedianWallMs: median(exPairs.map(pair => pair[method].wallMs)),
      requests: runs.reduce((sum, record) => sum + record.modelRequests, 0),
      modelToolCalls: runs.reduce((sum, record) => sum + record.toolCalls.length, 0),
      localGroundingQueries: runs.reduce((sum, record) => sum + (record.trace?.groundingSamples?.length || 0), 0),
    };
  }
  output.agentOnlyCorrect = exPairs.filter(pair => pair.proposed.executionCorrect && !pair.baseline.executionCorrect).map(pair => pair.id);
  output.baselineOnlyCorrect = exPairs.filter(pair => pair.baseline.executionCorrect && !pair.proposed.executionCorrect).map(pair => pair.id);
  output.pairedTokenReduction = output.baseline.pairedTokens ? 1-output.proposed.pairedTokens/output.baseline.pairedTokens : null;
  return output;
}
const demos = new Set(manifest.knownDemoIds);
const groups = { all50: summarize(pairs), demos10: summarize(pairs.filter(pair => demos.has(pair.id))),
  new40: summarize(pairs.filter(pair => !demos.has(pair.id))),
  moderate: summarize(pairs.filter(pair => pair.difficulty === 'moderate')),
  challenging: summarize(pairs.filter(pair => pair.difficulty === 'challenging')) };
const all = groups.all50;
const sourceUnchanged = Object.fromEntries(Object.entries({ ...main.data.protocol.implementationHashes, ...frozen.files }).map(([path, hash]) => [path, createHash('sha256').update(readFileSync(path)).digest('hex') === hash]));
const complete = all.exPairs === 50 && all.tokenPairs === 50 && Object.values(sourceUnchanged).every(Boolean);
const achieved = complete && all.proposed.exCorrect > all.baseline.exCorrect && all.proposed.totalTokens < all.baseline.totalTokens;
const original = readRun('original-agent'), candidateA = readRun('improved-agent');
assert.equal(original.data.records.length + candidateA.data.records.length, 20);
const pilotPairs = original.data.records.map(record => ({ id: record.caseId, baseline: record,
  proposed: candidateA.data.records.find(candidate => candidate.caseId === record.caseId) }));
const pilot = summarize(pilotPairs);
const output = { generatedAt: new Date().toISOString(), allRunsAttempted: true, achieved, complete, criteria: frozen.primaryCriteria,
  groups, pilot: { note: 'baseline/proposed keys here mean original Agent/candidate A; final candidate B was revised offline and evaluated only on the fixed 50.', metrics: pilot },
  sourceUnchanged, manifestSha256: frozen.evaluationSha256,
  rawBatches: { original: original.path, candidateA: candidateA.path, final50: main.path },
  totalTaskRuns: 120, thinkingOffVerified: main.data.records.every(record => record.thinkingOffVerified),
  perCase: pairs.map(pair => ({ id: pair.id, dbId: pair.dbId, difficulty: pair.difficulty, cohort: demos.has(pair.id) ? 'known-demo' : 'new',
    baseline: { ex: channelFailure(pair.baseline) ? null : pair.baseline.executionCorrect, usage: pair.baseline.usage, wallMs: pair.baseline.wallMs },
    agent: { ex: channelFailure(pair.proposed) ? null : pair.proposed.executionCorrect, usage: pair.proposed.usage, wallMs: pair.proposed.wallMs,
      requests: pair.proposed.modelRequests, toolCalls: pair.proposed.toolCalls.length, groundingQueries: pair.proposed.trace?.groundingSamples?.length || 0 } })) };
const metricPath = 'results/metrics/skills-optimization-20261113.json';
writeFileSync(metricPath, JSON.stringify(output, null, 2));
const ex = (group, method) => `${group[method].exCorrect}/${group[method].assessed}`;
const pairedEx = (group, method) => `${group[method].pairedExCorrect}/${group.exPairs}`;
const fmt = number => number == null ? '缺失' : Number(number).toFixed(1);
const pct = number => number == null ? '不可计算' : `${(number*100).toFixed(1)}%`;
const row = pair => `| ${pair.id} | ${pair.dbId} | ${demos.has(pair.id) ? '原10题' : '新增'} | ${channelFailure(pair.baseline) ? '未评估' : pair.baseline.executionCorrect ? '✓' : '✗'} | ${channelFailure(pair.proposed) ? '未评估' : pair.proposed.executionCorrect ? '✓' : '✗'} | ${pair.baseline.usage.total ?? '缺失'} | ${pair.proposed.usage.total ?? '缺失'} | ${pair.proposed.modelRequests} | ${pair.proposed.toolCalls.length} |`;
const lines = [
  '# Skills 优化与固定 50 题对照实验', '', '日期：2026年11月13日。', '',
  achieved ? '**本轮达到预先规定的双重指标：Agent EX 更高，全部50题的聚合 Token 更少。**' : complete ? '**本轮未同时达到“Agent EX 更高且聚合 Token 更少”的目标。保留全部题目、失败与原始结果，不据此更换样本或挑选重跑结果。**' : '**50题均已完成双方运行尝试；由于请求失败或 Usage 缺失，无法确认完整50题达到双重指标。缺失 Usage 不按零计，不把通道失败解释成模型能力。**', '',
  '## 结果', '', '| 范围 | Baseline 配对 EX | Agent 配对 EX | 完整 Token 配对数 | Baseline 配对 Tokens | Agent 配对 Tokens | Agent Token 减少 |',
  '| --- | --- | --- | ---: | ---: | ---: | ---: |',
  ...Object.entries(groups).map(([name, group]) => `| ${name} | ${pairedEx(group,'baseline')} | ${pairedEx(group,'proposed')} | ${group.tokenPairs} | ${group.baseline.pairedTokens} | ${group.proposed.pairedTokens} | ${pct(group.pairedTokenReduction)} |`), '',
  `各方法独立可评估记录：Baseline ${ex(all,'baseline')}；Agent ${ex(all,'proposed')}。主表使用同一批可评估配对，排除任一方通道失败的题，避免分母不同；这不是把失败题换成别的题。`, '',
  `相同有效配对的平均端到端时间：Baseline ${fmt(all.baseline.pairedMeanWallMs/1000)} 秒，Agent ${fmt(all.proposed.pairedMeanWallMs/1000)} 秒；中位数分别为 ${fmt(all.baseline.pairedMedianWallMs/1000)}、${fmt(all.proposed.pairedMedianWallMs/1000)} 秒。时间包含 Agent、SQL 与 EX 评测；不同于只含 AgentRun 的 latencyMs。`, '',
  `Agent 单独正确题：${all.agentOnlyCorrect.join('、') || '无'}。Baseline 单独正确题：${all.baselineOnlyCorrect.join('、') || '无'}。`, '',
  `完整50题 Token 总量：Baseline ${all.baseline.totalTokens ?? '无法计算'}；Agent ${all.proposed.totalTokens ?? '无法计算'}。通道失败：Baseline ${all.baseline.channelFailures.join('、') || '无'}；Agent ${all.proposed.channelFailures.join('、') || '无'}。缺失 Usage：Baseline ${all.baseline.missingUsage.join('、') || '无'}；Agent ${all.proposed.missingUsage.join('、') || '无'}。`, '',
  '## 实际优化内容', '',
  '- 三个 Pi Skill 分别补充字段语义与连接、统计总体与分母、语义核对与定向修复规则。按问题加载规划段落；工具尚不可用时不加载工具及修复段落。没有额外的路由模型请求。',
  '- Schema 检索保留 evidence 明确提到的短字段及低分表字段，补齐已有外键路径，并修正短复数表名匹配。选中表仍保留全部列，同时保留类型，避免只知道列名却混淆语义。',
  '- 对 evidence 中短分类编码，最多预取2列、每列5个实际值。取样是本地只读准备，另记 trace.groundingSamples 与耗时；不冒充模型工具调用。样本非穷尽，未出现的值不视为不存在。',
  '- 仍使用 Pi Coding Agent SDK、每题独立内存 Session、Thinking Off、原有只读边界及预算。Baseline 的直接提示、完整紧凑 Schema 和模型配置保持不变。',
  '- Benchmark 支持固定身份清单及单方法开发验证。清单只能选择题号，不能覆盖原始问题、evidence 或注入参考 SQL。新增端到端 wallMs，保留每次响应 Usage、全部 SQL、工具及本地取样轨迹。', '',
  '## 选题与开发过程', '',
  '正式50题在优化前固定为25道中等、25道困难，包含原有10题和额外40题。新增40题排除了此前预测与选题文件出现的74个身份；另取10题作为开发验证，与正式50题不重叠。这50题含已知演示题，因此不宣称全部为未见测试集。', '',
  `额外20次任务运行全部保留：原版 Agent ${ex(pilot,'baseline')}，候选A ${ex(pilot,'proposed')}；双方可比较的 EX 配对 ${pilot.exPairs} 道，完整 Usage 配对 ${pilot.tokenPairs} 道，原版/候选A配对 Tokens 为 ${pilot.baseline.pairedTokens}/${pilot.proposed.pairedTokens}。候选A的通道中断单独记录。随后候选B仅离线修订，没有额外在线重试。`, '',
  '最终候选B与Baseline对正式50题各运行一次，交替先后顺序，不并发请求服务商。正式结果生成后不再调参、不更换答错题。总计120次任务运行；任务内至多4次模型请求、5次工具执行、2次共享修复，未开启隐式重试。', '',
  `正式实现文件与冻结协议一致：${Object.values(sourceUnchanged).every(Boolean) ? '是' : '否'}；Thinking Off 验证：${output.thinkingOffVerified ? '全部通过' : '存在未验证项'}。选题 SHA256：${frozen.evaluationSha256}。`, '',
  '## 结论边界', '',
  '该实验同时改变了 Skill 内容、按题加载、Schema 召回和分类值准备，衡量的是整个方案，不能把差异单独归因于“Skill 更长”。个别题的 EX 匹配仍需语义审查，尤其是题面与 evidence 存在冲突的统计题。一次运行不足以证明稳定优势；后续需在独立题集上重复，并做相同 Schema 与单独移除各模块的消融对照。', '',
  'Token 统计包括所有已记录服务商请求的输入、输出及缓存命中输入；不只统计最终回答，也不只挑双方正确题。通道失败保留为未评估，缺失 Usage 保留 null。若完整配对不足50，配对子集不能冒充完整50题的成本结论。', '',
  '当前 Web 服务未重启，已有历史未由本实验删除；实验通过 CLI 独立运行，不把100条评测记录写入网页历史。完整后端代码改进需在以后安全重启时加载。', '',
  '## 复现与证据', '',
  '```powershell', 'node --import tsx scripts/run-benchmark.ts --mode full --selection manifest --selection-manifest results/selections/skills-optimization-20261113-eval50.json --output-dir results/validation/skill-optimization-repeat',
  'node --import tsx scripts/analyze-prompts.ts', '```', '',
  '复现命令会产生新的在线调用，不属于本次已执行预算。analyze-prompts 只测字符长度，不作为 Token 或 EX 证据。', '',
  `原始正式批次：[完整预测与轨迹](../../${main.path})。`,
  `汇总指标：[JSON](../metrics/skills-optimization-20261113.json)。`,
  `冻结协议：[协议](../validation/skill-optimization-20261113/frozen-protocol.json)。原版、候选A与最终源码快照均保留在同一验证目录。`, '',
  '## 全部50题逐题结果', '', '| 题号 | 数据库 | 范围 | Baseline EX | Agent EX | Baseline Tokens | Agent Tokens | Agent请求 | Agent工具 |',
  '| --- | --- | --- | --- | --- | ---: | ---: | ---: | ---: |', ...pairs.map(row), '',
];
const reportPath = 'results/analysis/skills-optimization-20261113.md';
writeFileSync(reportPath, lines.join('\n'));
console.log(JSON.stringify({ reportPath, metricPath, achieved, complete, summary: all, sourceUnchanged: Object.values(sourceUnchanged).every(Boolean) }, null, 2));
