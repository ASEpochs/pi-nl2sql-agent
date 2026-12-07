# 实施记录与实验口径

记录日期：2026-10-22（Asia/Shanghai）。本文件解释实际实现与验证边界；最终数值以 `results/reports/` 中完成的 Full 批次为准。

## 阶段一：环境与官方接口核查

项目采用 Node.js 24、TypeScript、Pi `@earendil-works/pi-coding-agent@1.3.0` 与 `@earendil-works/pi-ai@1.3.0`，SQLite 使用 Node 内置模块。未引入其他 Agent 框架，也未以手写 LLM 循环替代 Pi。

本次重新访问以下官方文档，均返回 HTTP 200，并核对关键接口：

| 官方资料 | 实际使用的内容 |
|---|---|
| [Pi SDK](https://pi.dev/docs/latest/sdk) | `createAgentSession`、`session.prompt`、`session.messages`、`SessionManager.inMemory`、`session.dispose` |
| [Pi Skills](https://pi.dev/docs/latest/skills) | 每个技能独立目录和 `SKILL.md`，以 frontmatter 的 name/description 供 Pi 发现 |
| [Pi Extensions](https://pi.dev/docs/latest/extensions) | `pi.registerTool`、`pi.on`、Provider 请求/流事件及工具事件 |
| [Pi 模型配置](https://pi.dev/docs/latest/models-configuration) | OpenAI-compatible `samplingParams` 合并到实际请求体 |
| [SiliconFlow Chat Completions](https://docs.siliconflow.cn/cn/api-reference/chat-completions/chat-completions) | `enable_thinking` 切换推理模式，使用 `false` |
| [BIRD Mini-Dev](https://github.com/bird-bench/mini_dev) | 官方 SQLite 问题、难度字段和官方结果集评测口径 |

## 阶段二：真实模型最小闭环

`scripts/test-model.ts` 经 Pi 发起真实请求，强制模型调用一个 Echo Extension 后返回确认文本，检查请求体、响应 thinking block、真实 Usage 和工具调用次数。当前验证输出保存在 `results/validation/model-smoke.json`：`ok=true`、`thinkingOffPayload=true`、1 次工具调用、2 次请求、2,107 Total Tokens。

这项验证证明实际 API 请求携带 `enable_thinking:false`，且本次响应没有 thinking block；它并不能观测服务端未公开的内部计算过程。实验不混用 Thinking On。密钥保存在本机 `.env` 中，由 dotenv 加载，未进入代码、报告或请求轨迹；轨迹只保存请求体，不保存鉴权 Headers。

## 阶段三：实际 Agent 和工具

每题、每方法创建独立内存 Pi Session，禁用文件与终端工具，并禁止加载上下文文件。Gold SQL 仅在评测边界读取。Baseline 获得完整 Schema、问题与 Evidence；Proposed 获得同一问题与 Evidence，并使用四个数据库工具。

Pi 发现三个 Skill 后，程序将三份精简正文预加载到 Proposed 提示。这确保无文件读取工具的实验仍能使用 Skill。**当前版本没有渐进式正文加载，也没有 Schema 缓存**。不能据此声称渐进加载或缓存已节省 Token。

工具使用 SQL AST 检查、单条 SELECT/CTE 限制和只读 SQLite 连接。查询与 EXPLAIN 在独立 Node 子进程中执行，父进程限制运行时间，避免同步 SQLite 阻塞导致 JavaScript 定时器失效。子进程输出还有 4 MiB 上限。工具返回最多 50 行、6,000 字符；最终评测不使用这份截断反馈。

每题最多 8 次模型请求、8 次实际工具执行和 2 次 SQL 修复；模型单请求 60 秒，Agent 单题 120 秒，数据库操作 5 秒。修复定义为：一次 SQL 工具返回错误后，提交不同 SQL 到验证或执行工具。请求预算和修复预算在运行边界强制执行。工具事件会记录尝试次数，因此拒绝的调用也会出现在轨迹中。

Schema 由 SQLite 表结构提供列类型、主键与外键；本版未集成 BIRD 额外列描述 CSV。部分库未声明外键，因此模型仍可能需要根据实际字段和样例补足关联含义。`get_schema` 的全文截断也可能丢失字段，这是本次需要分析的实现瓶颈。

## 阶段四：数据选择与顺序

官方代码和文档快照为 revision `abd11b6db92a1c9f809b32f7564c7c71b34d67f0`；问题和数据库为另行下载的文件，不受这个Git commit固定。实际来源及问题、压缩包、9个选中SQLite库的SHA-256记录在 `benchmarks/bird/data-provenance.json`。既有清单和轨迹中的 `dataset.revision` 保留原值，表示代码快照，复现数据应另核对文件指纹。使用原始 500 条 SQLite 任务的官方 `difficulty` 字段，种子 2026，分别选择 8 条 Moderate 和 8 条 Challenging。题目 ID、数据库、问题、Evidence 和来源位于 `benchmarks/bird/selected_cases.json`，不包含 Gold SQL。

先完成 Smoke 的 `1506, 1110, 477, 1192` 四题，每题两种方法；随后运行同一固定清单的 16 题 Full。Full 包含 Smoke 中的四题，是新的完整批次；两批不混合求平均。不能把模型温度 0 当作服务端输出完全确定的保证。

早期 Baseline 错误地应用了 6,000 字符工具限制，导致关键字段丢失；已经改成完整 Schema，新增回归测试。两次不完整旧 Smoke 和一次为补日志而中断的 Full 已移至 `results/invalidated/`，不参与正式报告。完成且修正公平性的早期 Smoke 留作诊断记录；它的 Input Token 是 Pi 的未缓存口径，Total Token 仍含缓存。最终 Full 保存缓存明细并使用完整输入 Token。

## 阶段五：统计与证据

逐次保存脱敏 Provider 请求体、原始 API Usage、Assistant stopReason/error、模型信息、工具参数和实际返回给模型的内容。每次方法执行后增量落盘；完成文件必须是 `status=completed`，Smoke 为 8 条、Full 为 32 条配对记录。报告脚本拒绝不完整、缺题或配对不一致的批次，并支持 `--source` 指定证据文件。

Pi 的规范化 `usage.input` 排除了缓存 Token。最终实现直接累加每次请求保存的原始 API `prompt_tokens`（含缓存）、`completion_tokens` 和 `total_tokens`，另存未缓存输入、缓存和reasoning分量，避免缓存或reasoning重复计数。任一次真实 Usage 缺失或无效时，主 Token 统计为缺失值，并保留已观测到的部分 Usage；完全未收到Usage时观测值也是null。API 配置中的价格为占位值，不作为真实货币费用。

完整批次审计发现题1481的超时竞态：第七轮原始Usage已收到，但Assistant消息未完成，旧汇总漏计3,413 Token。修复运行时统计后，使用 `scripts/audit-usage.ts` 离线生成 `full-2026-10-21T16-35-47-504Z-audited.json`，保留原件、来源SHA256、处理代码哈希、逐项修正和不变量检查；不重新调用模型，不改变任何SQL、EX、延迟或原始轨迹。题263没有Usage，继续保持缺失。正式数值采用审计副本，完整说明见 `results/validation/full-audit.md`。

EX 在同一库执行预测 SQL 和参考 SQL，按结果行集合相等判断，忽略行顺序与重复行，与 BIRD 官方主要集合比较规则一致。评测使用独立逻辑，不读取工具的截断数据；本地仍设 50,000 行安全上限。工具查询具备硬超时，独立评测执行器目前只设置 SQLite 锁等待限时，没有 CPU 执行中断。安全上限、解析器兼容性或本机 SQLite 版本可能与官方环境不同，因此结果应称为本地 BIRD EX，不能当成官方排行榜成绩。

自动报告提供分难度均值、nearest-rank P50/P95；CSV导出全部32条方法运行。Token缺失时仅展示带覆盖数的观测均值，metrics JSON的完整全组均值保持null；相对Token变化只比较双方Usage完整的相同题目。案例分析以真实SQL、工具反馈和本地执行为依据，不能将没有消融验证的差异归因于某个Skill的独立贡献。

## 验证命令

```powershell
node node_modules/typescript/bin/tsc --noEmit
node --import tsx --test tests/*.test.ts
node --import tsx scripts/test-agent.ts
node --import tsx scripts/test-model.ts
node --import tsx scripts/run-benchmark.ts --mode smoke
node --import tsx scripts/run-benchmark.ts --mode full
node --import tsx scripts/generate-report.ts
```

最终本地回归共14项：原有9项覆盖请求预算、只读/多语句拒绝、完整Baseline Schema、修复预算、EX集合判定、子进程查询及EXPLAIN、首行前CPU超时、子进程只读保护和超大单字段输出限制；另4项覆盖原始Usage在超时、缓存、缺失与无效字段情况下的统计，1项覆盖Token配对、全部CSV导出和默认选择审计副本。实际运行记录位于 `results/validation/local-checks.json`。离线Agent验证通过四个真实Extension和三个Skill的Pi发现；模型Smoke输出另存于validation。

后续研究应优先在新的留出样本验证：紧凑且完整的 Schema 目录、按表取列的结构化反馈、只在必要时验证、最终 SQL 输出约束、渐进 Skill 加载，以及 Skills-only / Tools-only 消融。当前 16 题单次运行只用于方案验证，不足以得出普遍或因果结论。
