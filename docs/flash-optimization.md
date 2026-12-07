# DeepSeek Flash 非思考模式优化说明

更新日期：2026-11-02。目标模型为用户指定的 AOKAPI `deepseek-v4.1-flash`。保留 Pi SDK 1.3.0，未训练或修改模型权重；优化对象是推理时的输入、工具选择、反馈和终止策略。

## 当前交付状态

已实现双服务商切换、Flash 请求配置、词汇 Schema 召回和外键路径补全、按题选择 Skills、编译失败时启用工具修复、统一修复预算、累计 Usage 与有界执行。类型检查、离线测试、Agent 验证和 Web 构建有独立验证记录。

**2026-11-02 更正：目标模型可以使用。** 先前系统环境中的另一把 AOKAPI 密钥覆盖了项目 `.env`，503 属于那把错误密钥的结果，不代表用户提供的密钥不可用。修复后，目标模型目录检查及 Pi thinking-off 工具调用均成功；四题配对结果为 Baseline 2/4、Agent 3/4，平均 Token 1,097.5 → 4,001.75，平均延迟 2.62 → 6.90 秒。小样本中准确率提高，但 Token 和时间增加。详情见 `results/reports/smoke-selected-compact-2026-11-02T09-44-27-753Z.md`。

随后调整为优先直接输出 SQL，由本地编译检查；同四题复测 Agent 为 2/4、平均 1,824 Token、3.43 秒，Baseline 为 3/4、1,077.25 Token、2.95 秒。初始 Agent 为 3/4、4,001.75 Token、6.90 秒，跨次对比显示成本下降但正确数下降，不能排除模型波动。另四题（245、129、218、62）两组均为 2/4，Agent 与 Baseline 分别平均 1,486.25 和 643.5 Token、3.99 和 3.80 秒。两题在先前缺库的留出尝试中已观察，因此并非完全盲测。每批逐题记录及失效样本说明见 `results/validation/flash-validation-correction.md`。当前不宣称达到相对 Baseline 的目标。

## 为什么 Agent 有时更贵、更慢

累计 Token 包含每次模型请求的输入和输出。一次工具往返往往使下一次请求重传问题、Schema、Skills、此前模型消息和工具结果。即使工具本地运行不收模型费用，多轮请求依然可能昂贵。延迟还包含服务商排队、网络、生成、工具进程启动和数据库执行。

过去的 Schema 名称目录省去了类型，但需要模型再查 Schema。若字段反馈又被截断，可能形成重复查询和修复循环。工具成功后还让模型写一遍最终 SQL，也增加一次本来可以省去的请求。简单题的直接生成已经正确时，Agent 通常没有准确率收益可以抵消这些成本。

因此目标是提高同一模型在一定成本下的系统表现，不是承诺每题都同时更准、更快、更省。结果应看配对分布和准确率—成本关系。

## 实现与取舍

| 位置 | 改动 | 原因和边界 |
|---|---|---|
| `src/config.ts`、`configs/models.json` | 单一活动密钥选择 provider 和默认模型；Flash 使用 `thinking.type=disabled`，Pi 会话使用 `thinkingLevel=off` | 不把 Qwen 的 `enable_thinking=false` 直接照搬给 DeepSeek；目标模型的 Pi 工具调用与 thinking-off 请求已实测 |
| `src/agent/schema-retrieval.ts` | 按问题和 Evidence 召回表，补全外键桥接，弱证据回退 | 有损筛选可能遗漏语义相关表；编译不能发现合法但答非所问的 SQL |
| `src/agent/compact-schema.ts` | 保留全部表、列、类型、主键、NOT NULL 与外键，去除冗余 JSON 元数据键 | 不按问题关键词删字段，避免漏掉桥接表；不包含额外数据字典 CSV |
| `src/agent/nl2sql-agent.ts` | 两组相同简洁 system prompt，隔离通用 Coding Agent 文档和全局扩展 | 降低无关提示开销，避免继承未知上下文 |
| `skills/*/SKILL.md` | 本地规则选择一至三个短 Skill，聚焦输出粒度、连接、过滤、单位、聚合与 NULL | 无额外分类模型请求；规则仍可能误判复杂度 |
| `extensions/nl2sql-tools.ts` | 恢复阶段启用 `get_sample_values`、`execute_sql`、`submit_sql` | 首次调用无工具定义；编译错误时恢复完整 Schema |
| Pi `agent.finishTurn` | 成功提交后结束当前任务 | SQLite 只做编译；通过编译不代表语义正确，必要的结果检查须在提交前做 |
| 本地最终文本处理 | 模型直接返回 SQL 时在本地编译；只有真实编译错误才追加修复请求 | 成功文本回答不额外调用模型；不会凭空自评或反复“再检查一次” |
| `model-request-timeout.ts` | 禁用 SDK 隐式重试，并记录非 2xx 响应状态 | 一次失败对应一次可观测尝试；请求预算不会被重试悄悄突破 |
| SQLite 工具 | 查询、编译和样例值读取进入有界子进程；返回有效 JSON，按完整行缩减并标记截断 | 防止 CPU 查询阻塞和半截 JSON；截断的空样本不能证明完整查询没有结果 |
| benchmark/report | 默认使用紧凑 Baseline，交替运行顺序，支持固定种子抽样及排除清单，每批保存选题清单与实现哈希 | 信息量有差异；不保证消除远端排队或缓存波动 |

兼容性说明：五个 Extension 工具仍注册在工具库；默认 adaptive 会话首次不向模型暴露工具，编译失败时启用三个工具并提供完整 Schema。旧 full 策略一开始启用三个工具，但 Skill 已压缩，不能作为历史版本的精确复现。调用缓存只省去重复数据库工作和大段返回。

## 当前预算

- 每题最多 4 次模型请求、5 次未命中缓存的工具执行。
- 工具报错后的 SQL 变更与本地编译失败触发的 follow-up 共享最多 2 次修复预算。轨迹中预算拒绝的尝试仍可见。
- 单请求 60 秒、每题 120 秒；请求预算和时间预算任一触达即停止。
- 每次 SQLite 操作最多 5 秒，查询默认最多返回 5 行，工具文本最多 2,500 字符；样例值最多 20 个。
- 单次输出最多 1,200 tokens。配置中的 65,536 contextWindow 是项目设置，未独立核验为服务商规格。
- `cost` 的零值是占位配置，不表示模型免费；本项目报告 Token，不据此估算人民币。

这些限额用于控制风险，不代表最优超参数；未做搜索或基准验证。超时/预算失败保留，不能从 EX 分母删除。当前 SQLite 工作进程使用同步子进程接口，因此单个查询仍会短暂占用 Web 主进程等待时间；这是研究原型的并发局限。

## 可复核的离线证据

`results/validation/flash-prompt-sizes.json` 和同名 Markdown 是直接输出策略调整之前，在本地 16 题数据库上取得的历史快照：

| 测量 | 平均字符数 |
|---|---:|
| 完整 JSON Schema | 5,920.56 |
| 同信息紧凑 Schema | 1,952.88 |
| 完整 Schema 的 Baseline user prompt | 6,426.19 |
| 紧凑 Schema 的 Baseline user prompt | 2,458.50 |
| 历史 full Agent user prompt | 3,827.56 |

Schema 字符数减少 **67.02%**。单位是 JavaScript UTF-16 code units；不含工具定义和消息封装，不能等同真实 Token。该表属于历史 full 策略快照，不代表当前 adaptive 策略。

离线集成测试运行真实 Pi Session、真实 SQLite 与本地 OpenAI SSE 模拟服务，验证：

1. 成功 `submit_sql` 只发一次请求，保留其工具消息和 Usage。
2. 错误列名由真实 SQLite 拒绝，再由脚本响应修正；总计两次请求。
3. 正确文本 SQL 本地编译后结束，错误文本才发起 follow-up。
4. 多次错误到达修复预算后停止，不返回已知失败 SQL。
5. HTTP 503 只尝试一次，记录状态，缺失 Usage 保留 null。
6. Baseline 不带自定义工具与 Skill，保留完整紧凑 Schema。

模拟服务固定返回的 120 tokens 仅用于验证累计账本；不是 DeepSeek 实际消耗。离线测试不能证明模型会遵循提交策略，也不能证明语义 EX 提升。

## .env 的统一格式

本机 `.env` 已配置用户提供的 AOKAPI 密钥，原 SiliconFlow 密钥留在注释行。不要把真实值拷到报告。

```dotenv
# 只保留一个有效密钥，另一个整行注释
AOKAPI_API_KEY=YOUR_AOKAPI_KEY
# SILICONFLOW_API_KEY=YOUR_LEGACY_KEY

# 以下保持注释，才能随密钥自动切换默认模型
# PI_NL2SQL_PROVIDER=aokapi
# PI_NL2SQL_MODEL=deepseek-v4.1-flash
# AOKAPI_BASE_URL=https://aokapi.com/v1
# SILICONFLOW_BASE_URL=https://api.siliconflow.cn/v1
NL2SQL_WEB_PORT=8787
```

切换到 SiliconFlow 时，注释 AOKAPI 行、取消 SiliconFlow 行注释，再重启服务。默认模型自动回到 `Qwen/Qwen3.5-35B-A3B`。若显式设置 `PI_NL2SQL_MODEL` 或 `PI_NL2SQL_PROVIDER`，需同步修改或注释它们。两把密钥同时有效且没有明确指定 provider 时，程序报配置冲突，不静默选一个。当 `.env` 包含活动密钥时，项目先清除继承的两组密钥与提供商选择，再采用文件配置；没有活动密钥时保留环境变量方式。

网页只展示活动 provider 的白名单模型；换密钥后必须重启后端并刷新网页。该界面模型目录是项目配置，`check:provider` 才查询当前密钥能看到的平台目录。

## 复现命令

评测范围按用户要求限定为部分中等题与困难题：小规模各 2 题，扩展各 8 题，不测试全量 BIRD。脚本的 `--mode full` 表示扩展 16 题子集。独立留出与重复测试可后续增强证据，不是本次必须跑完的额外批次。子集或具体题型有收益时可单独汇报，同时标明范围和该批全部结果。

在项目根目录运行，Node.js >=24：

```powershell
node node_modules/typescript/bin/tsc --noEmit
node --import tsx --test tests/*.test.ts
node --import tsx scripts/test-agent.ts
node node_modules/vite/bin/vite.js build --config web/vite.config.js
node --import tsx scripts/analyze-prompts.ts

# 先检查通道；不列出目标模型就不要运行整批
node --import tsx scripts/check-provider.ts
# 验证真实工具调用、Usage 与 thinking-off 请求
node --import tsx scripts/test-model.ts

# 四题诊断：Baseline 完整紧凑 Schema，Agent 召回 Schema，相同模型
node --import tsx scripts/run-benchmark.ts --mode smoke --baseline-schema compact
# 固定开发集 16 题
node --import tsx scripts/run-benchmark.ts --mode full --selection selected --baseline-schema compact
# 不包含开发集 16 题的独立留出 16 题
node --import tsx scripts/run-benchmark.ts --mode full --selection holdout --baseline-schema compact
# 另做格式消融，不能把它当成同 Schema 的 Agent 纯收益
node --import tsx scripts/run-benchmark.ts --mode full --selection selected --baseline-schema full

# 指定刚生成的完整批次；自动使用该批选题清单
node --import tsx scripts/generate-report.ts --source results/predictions/YOUR_RUN.json
```

对应 pnpm 快捷命令：`pnpm check:provider`、`pnpm test:model`、`pnpm analyze:prompts`、`pnpm benchmark:smoke`、`pnpm benchmark`、`pnpm report --source ...`。如果平台有意不公开可用模型，可用 `--skip-preflight` 跳过目录检查；实际请求仍可能因权限或通道问题失败。

已完成 4 题配对，若需要更多案例可扩展为 16 题。需要检查稳定性时可选独立重复 3 次，每次文件分开保存，不把重复题伪装成新的独立样本。逐题轮换 Baseline/Agent 先后顺序；不并发调用 provider。缓存、网络和限流仍可能影响耗时；小样本的 P95 接近最大值，须结合逐题记录解释。

## 评测与结论规则

Baseline：同一模型、问题、Evidence、完整紧凑 Schema，一次生成，不用 Skills/Tools。默认 Proposed 首次仅使用召回 Schema，省略类型及非空约束，并使用短 Skills；编译失败时提供完整 Schema 和工具。两者的信息量不同，结果不能单独归因于工具策略。原始完整 JSON Baseline 仅作为格式消融和历史参照。

最新固定 seed 的四题中，Baseline EX 4/4、平均 969.75 Token，Agent EX 2/4、平均 1184.25 Token；236 题双方正确且 Agent 为 317 对 361 Token。此个例是事后观察，不能代表整个批次或普遍收益。1227 题多次修复使 Agent 达到 3240 Token，1239 和 1037 题 Agent 错而 Baseline 对。记录及选题排除范围见 `results/validation/flash-validation-correction.md`。该批运行时 Baseline 多读一次 Schema，已修复，历史耗时因此带有偏差。

Gold SQL 只在 `loadBirdEvaluationReferences / evaluateBirdSql` 边界使用。Agent 输入类型不含 referenceSql，工具不读评测答案。当前本地 BIRD EX 比较结果集合，忽略顺序与重复行，并有本地 50,000 行保护；单库结果相同仍不能证明任意数据分布都等价。

Token 累加全部实际模型请求的 provider Usage，输入包含缓存读写，reasoning 不重复叠加到 output。Usage 缺失记 null，同时保留已观测部分；成本对比只用双方完整的同题配对。Thinking-off 的请求体开关和响应无 thinking block 是可观测检查，不能证明远端内部实现；reasoning_tokens 未提供时也不能填写为零。

正式报告应同时给出 EX 差值、完整配对的累计 Token、延迟分布、模型请求数、工具次数、错误率、Usage 覆盖率，以及“更准且更省”“更准但更贵”“同正确性更贵”“准确率退化”的逐题分布。16 题只能做研究原型分析；调过的开发集结果不能当成未见数据泛化证明，留出集一旦被用来反复调整，也就不再独立。

后续验收目标是在预先固定的中等、困难子集或明确题型上获得可验证改善：相同预算下 EX 更高，或 EX 不下降时累计 Token 更低；延迟单独核验。不要求所有题都改善，也不要求全量题库通过。部分题型有收益即可作为该范围的研究结果，仍需保留同批退化案例，避免将局部结论推广到整个 BIRD。
