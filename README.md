<div align="center">

# Pi-NL2SQL-Agent

### An observable, evaluation-aware natural-language-to-SQL research prototype

[简体中文](README_ZH.md) · [System screenshot](docs/images/system-overview.png)

**Pi Coding Agent · Skills and Tools · Read-only SQLite · BIRD EX evaluation**

[![Node.js](https://img.shields.io/badge/Node.js-24%2B-43853d?style=flat-square&logo=node.js&logoColor=white)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-3178c6?style=flat-square&logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Vue](https://img.shields.io/badge/Vue-3-42b883?style=flat-square&logo=vuedotjs&logoColor=white)](https://vuejs.org/)

</div>

![Pi-NL2SQL-Agent local workspace](docs/images/system-overview.png)

*Local interface using a synthetic SQLite example. No model request or benchmark result is shown.*

## Overview

Pi-NL2SQL-Agent is a research prototype for studying how an LLM-powered agent can translate natural-language questions into executable SQL over SQLite databases. Built on the **Pi Coding Agent SDK**, it provides a transparent path from schema discovery and SQL planning through constrained query execution and benchmark evaluation.

The project focuses on the engineering trade-offs between a direct-generation baseline and a tool-using agent. It records model usage, end-to-end latency, and tool traces, while keeping benchmark reference SQL and reference results inside the evaluation boundary. The prototype is intended for controlled experimentation and inspection; its benchmark results do not establish a general performance advantage.

## Key features

- **Pi-native agent sessions:** each question runs in an independent session with Skills and purpose-built SQL tools.
- **Two comparable methods:** a direct baseline and a proposed Pi agent can use the same model and database for controlled comparisons.
- **Read-only SQL execution:** SQLite tools accept a single `SELECT` or `WITH` query and reject writes, DDL, extension loading, and multi-statement input.
- **Evaluation boundary:** BIRD reference SQL and reference execution results are read only by the evaluator, never added to agent sessions, prompts, or tool output.
- **Observable runs:** captures provider Usage, end-to-end latency, SQL validation, and tool-call traces, including incomplete usage as missing rather than zero.
- **Provider switching:** supports AOKAPI and SiliconFlow configuration from environment variables. Thinking remains disabled for the configured DeepSeek Flash and Qwen3.5-35B-A3B models.
- **Local web workspace:** Vue interface with streamed events, query results, run history, and Agent/Baseline comparison.
- **Reproducible benchmark tooling:** selection manifests, smoke/full runs, usage audits, and Markdown/JSON/CSV report generation.

## Architecture

```mermaid
flowchart LR
  User[User] --> UI[Vue 3 + Vite]
  UI --> API[Node.js HTTP API + SSE]
  API --> Session[Independent Pi Coding Agent session]
  Session --> Skills[Schema Linking / SQL Planning / SQL Verification]
  Session --> Tools[Schema and SQL tools]
  Tools --> DB[Read-only SQLite worker]
  DB --> Tools
  Tools --> Session
  Session --> Trace[Usage, latency, and tool trace]
  Trace --> API
  API --> UI

  API --> Baseline[Direct-generation baseline]
  Eval[BIRD EX evaluation boundary] --> DB
  Eval -. reference SQL and results stay here .-> Eval
```

The web/API layer selects the local database and request mode. The Pi session receives only the question, evidence, schema context, and tool results needed for generation. The evaluator loads the benchmark reference independently and compares query results after generation; reference material is not exposed to the agent path.

## Project structure

```text
.
├── benchmarks/bird/       # BIRD loader and local benchmark setup; data is not included
├── configs/               # Model/provider and experiment configuration
├── docs/                  # Design and implementation notes
├── extensions/            # Pi SDK SQL tool definitions
├── scripts/               # Benchmark, report, provider, and web utilities
├── skills/                # Schema linking, SQL planning, and SQL verification
├── src/
│   ├── agent/             # Pi session, model policy, skills, usage, and tracing
│   ├── database/          # Read-only SQLite access and worker
│   └── evaluation/        # BIRD selection and isolated EX evaluation
├── tests/                 # Unit and integration tests
├── web/                   # Vue app, Vite config, and Node.js API
├── .env.example           # Safe local environment template
├── package.json
└── pnpm-lock.yaml
```

Generated predictions, traces, reports, downloaded benchmark data, and local configuration are excluded from version control.

## Requirements

- Node.js **24 or newer**
- pnpm (use Corepack or your existing pnpm installation)
- A local copy of the BIRD Mini-Dev artifacts for benchmark evaluation and database-backed tests
- One supported provider API key for live model requests

## Installation

```bash
git clone https://github.com/ASEpochs/pi-nl2sql-agent.git
cd pi-nl2sql-agent
corepack enable
pnpm install --frozen-lockfile
```

Create a local `.env` file from the safe template, then add **one** provider key. The `.env` file is ignored by Git.

```bash
cp .env.example .env
```

On Windows PowerShell, use `Copy-Item .env.example .env` instead. Then edit `.env` and set `AOKAPI_API_KEY` or `SILICONFLOW_API_KEY`.

The project does not redistribute BIRD Mini-Dev data. Obtain the dataset from its maintainers and follow its current terms. Point the app and evaluation scripts at the local SQLite data with `NL2SQL_WEB_DATABASE_ROOT` and `BIRD_MINI_DEV_DIR`, or place the files under `benchmarks/bird/data/mini_dev`. The preparation script reads local files and does not download data.

## Quick start

With a provider key and local SQLite databases configured, start the API and Vite development server:

```bash
pnpm dev
```

Open [http://127.0.0.1:5173](http://127.0.0.1:5173). Choose a database, select **Agent** or **Baseline**, enter a natural-language question, and inspect the generated SQL, execution result, trace, token usage, and latency. The server listens on `127.0.0.1:8787` by default; set `NL2SQL_WEB_PORT` to change it.

To build the frontend separately:

```bash
pnpm web:build
```

## Usage

### Prepare a local BIRD selection

After obtaining the official data files, create a prompt-safe selection manifest:

```bash
pnpm prepare:bird -- --data-dir path/to/mini_dev --revision <dataset-revision>
```

The default selection contains 8 moderate and 8 challenging cases. Add `-- --smoke-only` for a four-case development selection. The manifest stores case identity, question, evidence, and provenance; it does not store Gold SQL.

### Run a benchmark and generate a report

```bash
pnpm benchmark:smoke
pnpm benchmark -- --selection selected --baseline-schema compact
pnpm report -- --source results/predictions/<run-file>.json
```

Runs are written under `results/`, which is ignored by Git. Keep generated experiment artifacts local unless you have reviewed them for benchmark content and disclosure.

### Run checks

```bash
pnpm typecheck
pnpm test
pnpm test:agent
```

The complete test suite and benchmark commands need the local BIRD Mini-Dev files. `pnpm test:agent` exercises the agent/tool path with an offline fixture and does not require a live model call.

## Tech stack

| Area | Technologies |
| --- | --- |
| Agent runtime | Pi Coding Agent SDK 1.3.0 |
| Backend | Node.js 24+, TypeScript, HTTP, Server-Sent Events |
| Frontend | Vue 3, Vite |
| Database | SQLite, read-only worker, `node-sql-parser` |
| Validation | Zod, TypeScript, Node.js test runner |
| Providers | AOKAPI and SiliconFlow through OpenAI-compatible APIs |
| Benchmark | BIRD Mini-Dev, local execution-based (EX) evaluation |

## Roadmap

- [x] Pi SDK sessions with isolated per-question state
- [x] Read-only SQLite tools and SQL validation
- [x] Skills for schema linking, SQL planning, and SQL verification
- [x] Usage, latency, and tool-trace capture with a local web workspace
- [x] Separate evaluator boundary for BIRD execution comparison
- [ ] Expand evaluation across predeclared datasets and additional model/provider configurations
- [ ] Improve reproducibility packaging while keeping benchmark data and run artifacts outside the source repository

## License

No project license has been specified. Until one is added by the maintainer, all rights remain with the respective copyright holders. Third-party benchmark data is not included and remains subject to its own terms.

---

**Author:** [ASEpochs](https://github.com/ASEpochs) · **Personal homepage:** [asepochs.github.io](https://asepochs.github.io/)
