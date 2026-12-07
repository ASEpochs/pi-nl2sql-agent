# AGENTS.md

## 项目约束

- 保持 Pi Coding Agent SDK 为 Agent 主框架，不替换为 LangChain、LangGraph 或自定义普通 LLM 循环。
- 真实模型密钥只从活动服务商的 `SILICONFLOW_API_KEY` 或 `AOKAPI_API_KEY` 读取（用户明确要求双服务商切换），不写入仓库、日志、预测或报告。
- AOKAPI `deepseek-v4.1-flash` 必须使用 `samplingParams.thinking.type="disabled"`；会话保持 `thinkingLevel: "off"`。不要把通道不可用解释成模型指标。
- Qwen3.5-35B-A3B 必须保持 Thinking Off；模型配置使用 `samplingParams.enable_thinking=false`，会话使用 `thinkingLevel: "off"`。
- BIRD Gold SQL、参考执行结果只能由评测边界读取，不能进入 Agent session、prompt 或工具返回。
- SQLite 查询必须是单条只读 SELECT/CTE。禁止任何写入、DDL、扩展加载和多语句执行。
- 每个问题使用独立内存 Session；记录所有模型响应 Usage、端到端延迟和工具轨迹。

## 验证

修改后至少运行 `node node_modules/typescript/bin/tsc --noEmit`、`node --import tsx --test tests/*.test.ts` 和 `pnpm test:agent`（若包管理器无法启动，使用 `node --import tsx scripts/test-agent.ts`）。在线测试从本机忽略的 `.env` 或临时环境变量读取密钥，并限制请求数量。
