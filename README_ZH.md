<div align="center">

# Pi-NL2SQL-Agent

### 一个可观测、可评测的自然语言转 SQL 研究原型

**Pi Coding Agent · Skills 与 Tools · 只读 SQLite · BIRD EX 评测**

[![Node.js](https://img.shields.io/badge/Node.js-24%2B-43853d?style=flat-square&logo=node.js&logoColor=white)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-3178c6?style=flat-square&logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Vue](https://img.shields.io/badge/Vue-3-42b883?style=flat-square&logo=vuedotjs&logoColor=white)](https://vuejs.org/)

[English](README.md) · [系统运行截图](docs/images/system-overview.png)

</div>

![Pi-NL2SQL-Agent 本地工作台](docs/images/system-overview.png)

*截图中的 SQLite 数据为合成示例；未展示模型调用结果或基准测试结果。*

## 项目概述

Pi-NL2SQL-Agent 是一个用于研究大语言模型智能体如何将自然语言问题转换为 SQLite 查询的原型系统。项目基于 **Pi Coding Agent SDK**，串联数据库 Schema 探索、SQL 规划、受约束的只读查询执行和独立评测。

项目重点关注直接生成 SQL 的 Baseline 与使用 Skills、Tools 的 Pi Agent 两种方法之间的工程权衡。系统记录模型 Usage、端到端耗时和工具调用轨迹，并将 BIRD Gold SQL 与参考执行结果限制在评测边界内。本项目用于可控实验和过程检查；现有实验结果不代表普遍性能优势。

## 核心功能

- **Pi 原生独立会话：** 每个问题使用独立 Agent Session，并加载 SQL 任务专用 Skills 和工具。
- **两种方法对比：** 在相同模型和数据库下比较直接生成 Baseline 与 Pi Agent。
- **只读 SQL 执行：** SQLite 工具仅接受单条 `SELECT` 或 `WITH` 查询，拒绝写操作、DDL、扩展加载和多语句输入。
- **隔离的评测边界：** BIRD Gold SQL 和参考执行结果只由评测器读取，不进入 Agent 会话、提示词或工具返回。
- **运行过程可观测：** 记录 Provider Usage、端到端延迟、SQL 校验和工具调用轨迹；缺失的 Usage 保持为缺失，不伪记为零。
- **模型服务商配置：** 支持从环境变量切换 AOKAPI 与 SiliconFlow；当前配置的 DeepSeek Flash 和 Qwen3.5-35B-A3B 关闭 Thinking。
- **本地 Web 工作台：** Vue 界面提供流式事件、查询结果、历史记录及 Agent/Baseline 对比。
- **基准实验工具：** 提供题目选择清单、Smoke/Full 运行、Usage 审计及 Markdown、JSON、CSV 报告生成。

## 系统架构

```mermaid
flowchart LR
  User[用户] --> UI[Vue 3 + Vite]
  UI --> API[Node.js HTTP API + SSE]
  API --> Session[独立 Pi Coding Agent 会话]
  Session --> Skills[Schema Linking / SQL Planning / SQL Verification]
  Session --> Tools[Schema 与 SQL 工具]
  Tools --> DB[只读 SQLite Worker]
  DB --> Tools
  Tools --> Session
  Session --> Trace[Usage、耗时与工具轨迹]
  Trace --> API
  API --> UI
  API --> Baseline[直接生成 Baseline]
  Eval[BIRD EX 评测边界] --> DB
  Eval -. Gold SQL 与参考结果仅在此处 .-> Eval
```

Web/API 层选择本地数据库和执行模式。Pi 会话只接收生成 SQL 所需的问题、证据、Schema 上下文和工具结果。评测器独立加载基准参考内容，并在生成结束后比较查询结果；参考内容不会暴露给 Agent 执行路径。

## 项目结构

```text
.
├── benchmarks/bird/       # BIRD 加载与本地评测准备；数据不随仓库分发
├── configs/               # 模型、服务商和实验配置
├── docs/                  # 设计说明与系统截图
├── extensions/            # Pi SDK SQL 工具定义
├── scripts/               # 基准、报告、服务商和 Web 工具
├── skills/                # Schema Linking、SQL Planning、SQL Verification
├── src/
│   ├── agent/             # Pi 会话、模型策略、Skills、Usage 与追踪
│   ├── database/          # 只读 SQLite 访问与 Worker
│   └── evaluation/        # BIRD 题目选择与隔离的 EX 评测
├── tests/                 # 单元与集成测试
├── web/                   # Vue 前端、Vite 配置和 Node.js API
├── .env.example           # 不含密钥的本地环境变量模板
├── package.json
└── pnpm-lock.yaml
```

## 环境要求

- Node.js **24 或更新版本**
- pnpm（通过 Corepack 或已有 pnpm 安装）
- 运行基准评测与依赖真实数据库的测试时，需要本地 BIRD Mini-Dev 数据
- 调用在线模型时，需要一个受支持服务商的 API Key

## 安装

```bash
git clone https://github.com/ASEpochs/pi-nl2sql-agent.git
cd pi-nl2sql-agent
corepack enable
pnpm install --frozen-lockfile
```

从安全模板创建本地 `.env`，并填入一个服务商密钥。`.env` 已由 Git 忽略。

```bash
cp .env.example .env
```

Windows PowerShell 可使用 `Copy-Item .env.example .env`。然后在 `.env` 中设置 `AOKAPI_API_KEY` 或 `SILICONFLOW_API_KEY`。

项目不再分发 BIRD Mini-Dev 数据。请从数据维护方获取数据并遵守其适用条款。通过 `NL2SQL_WEB_DATABASE_ROOT` 和 `BIRD_MINI_DEV_DIR` 指向本地 SQLite 数据，或将文件放在 `benchmarks/bird/data/mini_dev` 下。数据准备脚本读取本地文件，不负责下载数据。

## 快速开始

设置服务商密钥和本地 SQLite 数据后，启动 API 与 Vite 开发服务器：

```bash
pnpm dev
```

浏览器打开 [http://127.0.0.1:5173](http://127.0.0.1:5173)，选择数据库与 **Agent** 或 **Baseline** 模式，输入自然语言问题，然后查看 SQL、执行结果、轨迹、Token 用量和耗时。API 默认监听 `127.0.0.1:8787`，可通过 `NL2SQL_WEB_PORT` 修改。

单独构建前端：

```bash
pnpm web:build
```

## 使用说明

### 准备本地 BIRD 题目清单

获取官方数据文件后，生成不含 Gold SQL 的题目选择清单：

```bash
pnpm prepare:bird -- --data-dir path/to/mini_dev --revision <dataset-revision>
```

默认清单包含 8 道中等题和 8 道困难题。开发时可加 `-- --smoke-only` 使用 4 道题。清单只记录题目标识、问题、证据和来源信息，不存储 Gold SQL。

### 运行基准并生成报告

```bash
pnpm benchmark:smoke
pnpm benchmark -- --selection selected --baseline-schema compact
pnpm report -- --source results/predictions/<run-file>.json
```

运行产物写入 Git 忽略的 `results/`。生成的实验数据应保留在本地，除非已逐项检查其中的基准内容和披露风险。

### 执行检查

```bash
pnpm typecheck
pnpm test
pnpm test:agent
```

完整测试套件和基准命令需要本地 BIRD Mini-Dev 文件。`pnpm test:agent` 使用离线 Fixture 验证 Agent/工具路径，不需要实时模型调用。

## 技术栈

| 模块 | 技术 |
| --- | --- |
| Agent 运行时 | Pi Coding Agent SDK 1.3.0 |
| 后端 | Node.js 24+、TypeScript、HTTP、Server-Sent Events |
| 前端 | Vue 3、Vite |
| 数据库 | SQLite、只读 Worker、`node-sql-parser` |
| 校验 | Zod、TypeScript、Node.js Test Runner |
| 模型服务商 | AOKAPI 与 SiliconFlow（OpenAI 兼容 API） |
| 基准评测 | BIRD Mini-Dev、本地执行结果（EX）评测 |

## 后续计划

- [x] 使用 Pi SDK 建立相互隔离的单题会话
- [x] 实现只读 SQLite 工具与 SQL 校验
- [x] 实现 Schema Linking、SQL Planning 和 SQL Verification Skills
- [x] 记录 Usage、耗时和工具轨迹，并提供本地 Web 工作台
- [x] 为 BIRD 执行结果比较设置独立评测边界
- [ ] 按预先声明的方案扩展数据集及模型/服务商配置评测
- [ ] 改进实验复现打包，同时让基准数据与运行产物留在源码仓库之外

## 许可证

项目当前未指定许可证。在维护者添加许可证前，相关权利仍属于各自权利人。第三方基准数据不包含在仓库中，并继续适用其自身条款。

---

**作者：** [ASEpochs](https://github.com/ASEpochs) · **个人主页：** [asepochs.github.io](https://asepochs.github.io/)
