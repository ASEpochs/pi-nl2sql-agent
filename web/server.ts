import "../src/load-env.mjs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { activeSelectableModels, configuredModelId, configuredProvider, projectRoot, resolveSelectableModelId } from "../src/config.js";
import { ReadonlySqliteDatabase, sanitiseSqliteError } from "../src/database/readonly-sqlite.js";
import { runNl2SqlAgent, type AgentLifecycleEvent, type AgentRun, type ExperimentMethod } from "../src/agent/nl2sql-agent.js";

/** Small dependency-free HTTP API for the local NL2SQL demo. */
const port = resolveWebPort(process.env.NL2SQL_WEB_PORT);
const databaseRoot = resolve(process.env.NL2SQL_WEB_DATABASE_ROOT || join(projectRoot, "benchmarks", "bird", "data", "mini_dev", "dev_databases"));
const frontendRoot = join(projectRoot, "web", "dist");
const maxBodyBytes = 64 * 1024;
const history: WebHistoryItem[] = [];

export interface WebDatabase {
  readonly id: string;
  readonly name: string;
  readonly path: string;
}

interface WebHistoryItem {
  readonly id: string;
  readonly createdAt: string;
  readonly dbId: string;
  readonly question: string;
  readonly method: ExperimentMethod;
  readonly run: AgentRun;
  readonly result?: unknown;
  readonly standardCaseId?: string;
  readonly ex?: boolean | null;
  readonly failures?: readonly WebFailure[];
}

export interface WebBirdCase {
  readonly id: string;
  readonly dbId: string;
  readonly difficulty: "moderate" | "challenging";
  readonly question: string;
  readonly evidence: string;
  readonly demo: {
    readonly category: "ex_gain" | "token_saving" | "limitation";
    readonly label: string;
    readonly note: string;
    readonly historical: z.infer<typeof demoExperimentSchema> & {
      readonly baseline: z.infer<typeof demoMetricsSchema>;
      readonly agent: z.infer<typeof demoMetricsSchema>;
    };
  };
}

const demoMetricsSchema = z.object({
  ex: z.boolean(), totalTokens: z.number().int().nonnegative(), latencyMs: z.number().int().nonnegative(),
  modelRequests: z.number().int().positive(), toolCalls: z.number().int().nonnegative(),
});
const demoExperimentSchema = z.object({
  source: z.string().min(1), runDate: z.string().min(1), model: z.string().min(1),
  provider: z.string().min(1), thinkingLevel: z.literal("off"), scope: z.string().min(1),
});
const demoManifestSchema = z.object({
  schemaVersion: z.literal(1), experiment: demoExperimentSchema,
  cases: z.array(z.object({
    id: z.string().min(1), dbId: z.string().min(1), difficulty: z.enum(["moderate", "challenging"]),
    question: z.string().min(1), evidence: z.string(),
    demo: z.object({
      category: z.enum(["ex_gain", "token_saving", "limitation"]), label: z.string().min(1), note: z.string().min(1),
      historical: z.object({ baseline: demoMetricsSchema, agent: demoMetricsSchema }),
    }),
  })).min(1),
});

export interface WebQueryInput {
  readonly database: WebDatabase;
  readonly question: string;
  readonly evidence: string;
  readonly standardCase?: WebBirdCase;
}

interface WebEvaluation {
  readonly caseId: string;
  readonly ex: boolean | null;
  readonly evaluator: "local-bird-ex";
  readonly error?: string;
}

export type WebFailureCategory = "http" | "agent" | "sql_execution" | "bird_evaluation";

export interface WebFailure {
  readonly category: WebFailureCategory;
  readonly stage: string;
  readonly code: string;
  readonly message: string;
}

type EventType = "status" | "skill" | "model_request" | "tool_start" | "tool_end" | "sql" | "result" | "evaluation" | "complete" | "error";

export function resolveWebPort(value?: string): number {
  if (value === undefined || value === "") return 8787;
  if (!/^\d+$/u.test(value) || !Number.isInteger(Number(value)) || Number(value) < 1 || Number(value) > 65_535) {
    throw new Error("NL2SQL_WEB_PORT must be an integer between 1 and 65535.");
  }
  return Number(value);
}

export function discoverDatabases(root = databaseRoot): WebDatabase[] {
  if (!existsSync(root)) return [];
  const found: WebDatabase[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const directory = entry.isDirectory() ? join(root, entry.name) : root;
    if (!entry.isDirectory() && extname(entry.name).toLowerCase() !== ".sqlite") continue;
    const files = entry.isDirectory()
      ? readdirSync(directory, { withFileTypes: true }).filter((item) => item.isFile() && extname(item.name).toLowerCase() === ".sqlite").map((item) => join(directory, item.name))
      : [join(root, entry.name)];
    for (const path of files) {
      const name = entry.isDirectory() ? entry.name : basename(path, extname(path));
      const id = slug(name);
      if (!found.some((item) => item.id === id)) found.push({ id, name, path: resolve(path) });
    }
  }
  return found.sort((a, b) => a.name.localeCompare(b.name));
}

/** Separate from benchmark selection. History is UI metadata, never model input.
 * Both manifests contain only prompt-safe task fields; no Gold SQL is read here. */
export function selectedCases(): WebBirdCase[] {
  const manifestPath = join(projectRoot, "benchmarks", "bird", "web_demo_cases.json");
  if (!existsSync(manifestPath)) return [];
  const parsed = demoManifestSchema.safeParse(JSON.parse(readFileSync(manifestPath, "utf8")));
  if (!parsed.success) throw new HttpError(500, "The BIRD Web demo manifest is invalid.");
  const { cases, experiment } = parsed.data;
  if (new Set(cases.map((item) => item.id)).size !== cases.length) throw new HttpError(500, "The BIRD Web demo manifest has duplicate case IDs.");
  return cases.map((item) => ({
    id: item.id, dbId: slug(item.dbId), difficulty: item.difficulty, question: item.question, evidence: item.evidence,
    demo: { ...item.demo, historical: { ...experiment, ...item.demo.historical } },
  }));
}

/** Validate standard task identity before constructing any Pi session. */
export function resolveWebQuery(body: Record<string, unknown>): WebQueryInput {
  if (body.caseId !== undefined) {
    if (typeof body.caseId !== "string" && typeof body.caseId !== "number") throw new HttpError(400, "caseId must be a BIRD case ID.");
    const selected = selectedCases().find((item) => item.id === String(body.caseId));
    if (!selected) throw new HttpError(404, "Unknown BIRD standard case.");
    if (body.dbId !== undefined && body.dbId !== selected.dbId) throw new HttpError(400, "dbId does not match the selected BIRD case.");
    if (body.question !== undefined && (typeof body.question !== "string" || body.question.trim() !== selected.question.trim())) throw new HttpError(400, "question does not match the selected BIRD case.");
    if (body.evidence !== undefined && (typeof body.evidence !== "string" || body.evidence.trim() !== selected.evidence.trim())) throw new HttpError(400, "evidence does not match the selected BIRD case.");
    return { database: databaseFor(selected.dbId), question: selected.question, evidence: selected.evidence, standardCase: selected };
  }
  const database = databaseFor(stringField(body, "dbId", 120));
  const question = stringField(body, "question", 12_000);
  if (body.evidence !== undefined && typeof body.evidence !== "string") throw new HttpError(400, "evidence must be a string.");
  const evidence = typeof body.evidence === "string" ? body.evidence.trim() : "";
  if (evidence.length > 12_000) throw new HttpError(400, "evidence is too long.");
  return { database, question, evidence };
}

function slug(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "database";
}

function databaseFor(id: string): WebDatabase {
  const database = discoverDatabases().find((item) => item.id === id);
  if (!database) throw new HttpError(404, `Unknown database: ${id}`);
  // A defence-in-depth check prevents an environment supplied path from
  // accidentally escaping the configured database directory.
  const relativePath = relative(databaseRoot, database.path);
  if (relativePath.startsWith("..") || isAbsolute(relativePath)) throw new HttpError(400, "Database path is outside the configured database directory.");
  return database;
}

class HttpError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

function json(response: ServerResponse, status: number, value: unknown): void {
  const body = JSON.stringify(value);
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Content-Length": Buffer.byteLength(body), ...corsHeaders() });
  response.end(body);
}

/** Stable machine-readable error details; `message` is safe for the local UI. */
export function webFailure(category: WebFailureCategory, stage: string, code: string, error: unknown): WebFailure {
  return { category, stage, code, message: safeError(error) };
}

export function agentFailure(error: unknown): WebFailure {
  return webFailure("agent", "agent", "AGENT_RUN_FAILED", error);
}

export function sqlExecutionFailure(error: unknown): WebFailure {
  return webFailure("sql_execution", "sql_execution", "SQL_EXECUTION_FAILED", sanitiseSqliteError(error));
}

export function birdEvaluationFailure(evaluation: WebEvaluation, hasSql: boolean): WebFailure | undefined {
  if (!hasSql) return webFailure("agent", "sql_generation", "SQL_NOT_GENERATED", evaluation.error || "No SQL was generated.");
  if (evaluation.ex === null || evaluation.error !== undefined) {
    return webFailure("bird_evaluation", "bird_ex", "BIRD_EX_FAILED", evaluation.error || "Local BIRD EX evaluation failed.");
  }
  return undefined;
}

function httpFailure(error: unknown, status: number): WebFailure {
  return webFailure("http", "request", `HTTP_${status}`, error);
}

function httpErrorBody(error: unknown, status: number): Record<string, unknown> {
  const failure = httpFailure(error, status);
  return { error: failure.message, failure, category: failure.category, stage: failure.stage, code: failure.code };
}

function corsHeaders(): Record<string, string> {
  return { "Access-Control-Allow-Origin": process.env.NL2SQL_WEB_ORIGIN || "http://localhost:5173", "Access-Control-Allow-Headers": "Content-Type", "Access-Control-Allow-Methods": "GET,POST,DELETE,OPTIONS" };
}

function sse(response: ServerResponse, type: EventType, data: unknown): void {
  if (response.writableEnded || response.destroyed) return;
  response.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
}

async function readJson(request: IncomingMessage): Promise<Record<string, unknown>> {
  let total = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.length;
    if (total > maxBodyBytes) throw new HttpError(413, "Request body is too large.");
    chunks.push(buffer);
  }
  if (!total) return {};
  let parsed: unknown;
  try { parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { throw new HttpError(400, "Request body must be valid JSON."); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new HttpError(400, "Request body must be a JSON object.");
  return parsed as Record<string, unknown>;
}

function stringField(body: Record<string, unknown>, key: string, maxLength: number): string {
  const value = body[key];
  if (typeof value !== "string" || !value.trim()) throw new HttpError(400, `${key} is required.`);
  if (value.length > maxLength) throw new HttpError(400, `${key} is too long.`);
  return value.trim();
}

function rowLimit(value: unknown, fallback: number, cap: number, field: string): number {
  if (value === undefined || value === null) return fallback;
  const number = typeof value === "string" && value.trim() ? Number(value) : value;
  if (typeof number !== "number" || !Number.isInteger(number) || number < 1) throw new HttpError(400, `${field} must be a positive integer.`);
  return Math.min(number, cap);
}

function transformSchema(dbId: string, database: ReadonlySqliteDatabase): unknown {
  return {
    dbId,
    tables: database.getSchema().map((table) => ({
      name: table.table,
      columns: table.columns.map((column) => ({ name: column.name, type: column.type, pk: column.primaryKey, notNull: !column.nullable })),
      foreignKeys: table.foreignKeys.map((foreignKey) => ({ from: foreignKey.from, to: foreignKey.to, table: foreignKey.table })),
    })),
  };
}

function makeCaseInput(input: WebQueryInput) {
  return { id: `web-${randomUUID()}`, dbId: input.database.id, question: input.question, evidence: input.evidence, databasePath: input.database.path };
}

/** Gold references are loaded inside this bounded evaluation process only.
 * The child returns EX/error, never the reference SQL or reference rows. */
export async function evaluateStandardCase(input: WebQueryInput, sql: string | null): Promise<WebEvaluation | undefined> {
  const standardCase = input.standardCase;
  if (!standardCase) return undefined;
  if (!sql) return { caseId: standardCase.id, ex: false, evaluator: "local-bird-ex", error: "No SQL was generated." };
  const evaluatorUrl = pathToFileURL(join(projectRoot, "src", "evaluation", "bird.ts")).href;
  const questionFile = join(projectRoot, "benchmarks", "bird", "data", "mini_dev", "mini_dev_sqlite.json");
  const script = [
    `import { readFileSync } from 'node:fs';`,
    `import { loadBirdEvaluationReferences, evaluateBirdSql } from ${JSON.stringify(evaluatorUrl)};`,
    `try {`,
    `  const input = JSON.parse(readFileSync(0, 'utf8'));`,
    `  const reference = loadBirdEvaluationReferences({questionFile: input.questionFile}, [input.caseId]).get(input.caseId);`,
    `  if (!reference || reference.dbId.replace(/[^a-z0-9]+/gi, '-').toLowerCase() !== input.dbId) throw new Error('BIRD reference database mismatch.');`,
    `  const evaluation = evaluateBirdSql({ databasePath: input.databasePath, predictedSql: input.sql, referenceSql: reference.referenceSql, busyTimeoutMs: 5000 });`,
    `  process.stdout.write(JSON.stringify({ ex: evaluation.correct, ...(evaluation.error ? {error: 'Local BIRD EX could not execute both result sets.'} : {}) }));`,
    `} catch { process.stdout.write(JSON.stringify({ex: null, error: 'Local BIRD EX evaluation failed.'})); }`,
  ].join("\n");
  return await new Promise<WebEvaluation>((resolveEvaluation) => {
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], { cwd: projectRoot, stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
    let output = "";
    let finished = false;
    const finish = (evaluation: Pick<WebEvaluation, "ex" | "error">) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      resolveEvaluation({ caseId: standardCase.id, evaluator: "local-bird-ex", ...evaluation });
    };
    const timer = setTimeout(() => { child.kill("SIGKILL"); finish({ ex: null, error: "Local BIRD EX exceeded the 10000 ms evaluation budget." }); }, 10_000);
    child.stdout.on("data", (chunk) => {
      output += String(chunk);
      if (output.length > 16_384) { child.kill("SIGKILL"); finish({ ex: null, error: "Local BIRD EX output exceeded its safety limit." }); }
    });
    child.on("error", () => finish({ ex: null, error: "Local BIRD EX process could not start." }));
    child.on("close", () => {
      try {
        const value = JSON.parse(output) as { ex?: unknown; error?: unknown };
        if (value.ex !== null && typeof value.ex !== "boolean") throw new Error("Invalid EX response");
        finish({ ex: value.ex as boolean | null, ...(typeof value.error === "string" ? { error: value.error } : {}) });
      } catch { finish({ ex: null, error: "Local BIRD EX returned an invalid result." }); }
    });
    child.stdin.on("error", () => undefined);
    child.stdin.end(JSON.stringify({ questionFile, caseId: standardCase.id, dbId: input.database.id, databasePath: input.database.path, sql }));
  });
}

async function runQueryStream(request: IncomingMessage, response: ServerResponse): Promise<void> {
  const body = await readJson(request);
  const input = resolveWebQuery(body);
  const { database: db, question } = input;
  const dbId = db.id;
  // The UI calls the tool-enabled mode "agent" while the experiment code
  // calls it "proposed". Accept both names at this API boundary.
  const method = body.method === "baseline" ? "baseline" : body.method === "proposed" || body.method === "agent" || body.method === undefined ? "proposed" : undefined;
  if (!method) throw new HttpError(400, "method must be baseline or proposed.");
  let modelId: string;
  try { modelId = resolveSelectableModelId(body.modelId); }
  catch (error) { throw new HttpError(400, safeError(error)); }
  if (!activeSelectableModels().some((model) => model.id === modelId)) throw new HttpError(400, "Selected model is unavailable for the active provider. Reload the model catalog.");
  // Do fallible database setup before committing to SSE headers, so these
  // errors remain ordinary, structured HTTP request failures.
  const database = new ReadonlySqliteDatabase(db.path);

  response.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive", ...corsHeaders() });
  response.flushHeaders?.();
  let connected = true;
  response.on("close", () => { connected = false; });
  const emit = (type: EventType, data: unknown) => { if (connected) sse(response, type, data); };
  const started = performance.now();
  const caseInput = makeCaseInput(input);
  emit("status", { state: "starting", method, modelId, dbId, question, historyId: caseInput.id });
  let run: AgentRun | undefined;
  let historyRecorded = false;
  let stage: "agent" | "sql_execution" | "bird_evaluation" = "agent";
  const failures: WebFailure[] = [];
  try {
    run = await runNl2SqlAgent(caseInput, method, {
      modelId,
      baselineSchema: "compact",
      onEvent: (event: AgentLifecycleEvent) => emit(event.type, event.data),
    });
    if (run.error !== undefined) {
      const failure = agentFailure(run.error);
      failures.push(failure);
      emit("error", { error: failure.message, ...failure });
    }
    emit("status", { state: run.error ? "completed_with_error" : "agent_completed" });
    if (run.sql) emit("sql", { sql: run.sql });
    let result: unknown;
    if (run.sql) {
      stage = "sql_execution";
      try { result = database.executeSql(run.sql); emit("result", result); }
      catch (error) {
        const failure = sqlExecutionFailure(error);
        failures.push(failure);
        result = { ok: false, error: failure.message, failure };
        emit("result", result);
        emit("error", { error: failure.message, ...failure });
      }
    }
    stage = "bird_evaluation";
    const evaluation = await evaluateStandardCase(input, run.sql);
    if (evaluation) {
      const evaluationFailure = birdEvaluationFailure(evaluation, Boolean(run.sql));
      if (evaluationFailure) {
        failures.push(evaluationFailure);
        emit("error", { error: evaluationFailure.message, ...evaluationFailure });
      }
      emit("evaluation", { ...evaluation, correct: evaluation.ex, ...(evaluationFailure ? { failure: evaluationFailure } : {}) });
    }
    const item: WebHistoryItem = { id: run.caseId, createdAt: new Date().toISOString(), dbId, question, method, run, ...(result === undefined ? {} : { result }), ...(evaluation ? { standardCaseId: evaluation.caseId, ex: evaluation.ex } : {}), ...(failures.length ? { failures: [...failures] } : {}) };
    history.unshift(item);
    if (history.length > 50) history.pop();
    historyRecorded = true;
    emit("complete", {
      ...(publicRun(run) as Record<string, unknown>),
      result,
      ...(failures.length ? { failures } : {}),
      ...(evaluation ? { ex: evaluation.ex, standardCaseId: evaluation.caseId, evaluation: { ...evaluation, correct: evaluation.ex } } : {}),
      execution: result && typeof result === "object" && "ok" in result
        ? (result as { ok?: unknown }).ok === false ? "error" : "success"
        : run.sql ? "success" : "no_sql",
      elapsedMs: Math.round(performance.now() - started),
    });
  } catch (error) {
    const failure = stage === "sql_execution" ? sqlExecutionFailure(error)
      : stage === "bird_evaluation" ? webFailure("bird_evaluation", "bird_ex", "BIRD_EX_FAILED", error)
        : agentFailure(error);
    failures.push(failure);
    emit("error", { error: failure.message, ...failure });
    if (!historyRecorded) {
      const failedRun: AgentRun = run ?? {
        method, caseId: caseInput.id, sql: null, rawResponse: "",
        usage: { input: null, output: null, total: null, reasoning: null },
        latencyMs: Math.round(performance.now() - started), modelRequests: 0, toolCalls: [], skills: [],
        thinkingOffVerified: false, error: failure.message,
      };
      history.unshift({ id: failedRun.caseId, createdAt: new Date().toISOString(), dbId, question, method, run: failedRun, failures: [...failures], ...(input.standardCase ? { standardCaseId: input.standardCase.id, ex: null } : {}) });
      if (history.length > 50) history.pop();
    }
  } finally {
    response.end();
  }
}

async function executeSqlEndpoint(request: IncomingMessage, response: ServerResponse): Promise<void> {
  const body = await readJson(request);
  const db = databaseFor(stringField(body, "dbId", 120));
  const sql = stringField(body, "sql", 12_000);
  const maxRows = rowLimit(body.maxRows, 50, 50, "maxRows");
  try {
    const result = new ReadonlySqliteDatabase(db.path).executeSql(sql, maxRows);
    json(response, 200, { ok: true, result });
  } catch (error) {
    const failure = sqlExecutionFailure(error);
    json(response, 400, { ok: false, error: failure.message, failure, category: failure.category, stage: failure.stage, code: failure.code });
  }
}

async function validateSqlEndpoint(request: IncomingMessage, response: ServerResponse): Promise<void> {
  const body = await readJson(request);
  const db = databaseFor(stringField(body, "dbId", 120));
  const sql = stringField(body, "sql", 12_000);
  const result = new ReadonlySqliteDatabase(db.path).validateSql(sql);
  json(response, 200, result);
}

/** Deliberately excludes raw assistant text, prompts, provider payloads and Gold.
 * All token figures come from the Agent's complete per-request accounting. */
export function publicRun(run: AgentRun) {
  return {
    method: run.method, caseId: run.caseId, sql: run.sql,
    modelId: typeof run.trace?.model === "object" && run.trace.model !== null && "id" in run.trace.model
      ? String((run.trace.model as { id: unknown }).id) : undefined,
    sqlSource: run.sqlSource, sqlVerification: run.sqlVerification,
    usage: run.usage, latencyMs: run.latencyMs, modelRequests: run.modelRequests,
    usageComplete: run.trace?.usageComplete,
    usageObservedRequests: run.trace?.usageObservedRequests,
    observedUsage: run.trace?.observedUsage,
    toolCalls: run.toolCalls.map(({ name, callId, args, result, durationMs, isError }) => ({ name, callId, args, result, durationMs, isError })),
    toolCallCount: run.toolCalls.length, skills: run.skills, thinkingOffVerified: run.thinkingOffVerified,
    repairRounds: run.repairRounds, error: run.error === undefined ? undefined : safeError(run.error),
  };
}

function safeError(error: unknown): string {
  return (error instanceof Error ? error.message : String(error))
    .replace(/\bBearer\s+[^\s,;]+/gi, "Bearer <redacted>")
    .replace(/\b(api[_-]?key|access[_-]?token|secret)\s*[:=]\s*["']?[^\s"',;]+/gi, "$1=<redacted>")
    .replace(/sk-[A-Za-z0-9_-]+/g, "<redacted-api-key>")
    .replace(/([?&](?:key|token|api_key|access_token)=)[^&#\s]+/gi, "$1<redacted>")
    .replace(/\b[A-Za-z]:\\[^\s"'<>]+/g, "<local-path>")
    .replace(/(?:^|\s)(\/(?:Users|home|tmp|private|mnt|workspace|workspaces)\/[^\s"'<>]+)/g, " <local-path>")
    .slice(0, 500);
}

/** Only the compiled Web directory is public; the project and .env stay private. */
function serveFrontend(pathname: string, response: ServerResponse): boolean {
  let decoded: string;
  try { decoded = decodeURIComponent(pathname); } catch { throw new HttpError(400, "Invalid URL path."); }
  if (decoded.includes("\\") || decoded.includes("\0") || decoded.split("/").some((part) => part.startsWith("."))) return false;
  const requested = resolve(frontendRoot, `.${decoded}`);
  const local = relative(frontendRoot, requested);
  if (local.startsWith("..") || isAbsolute(local)) return false;
  const file = existsSync(requested) && statSync(requested).isFile() ? requested
    : extname(decoded) === "" ? join(frontendRoot, "index.html") : undefined;
  if (!file || !existsSync(file)) return false;
  const mime: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".ico": "image/x-icon", ".woff2": "font/woff2" };
  const contentType = mime[extname(file).toLowerCase()];
  if (!contentType) return false;
  const content = readFileSync(file);
  response.writeHead(200, { "Content-Type": contentType, "Content-Length": content.length, "X-Content-Type-Options": "nosniff", "Cache-Control": extname(file) === ".html" ? "no-cache" : "public, max-age=3600" });
  response.end(content);
  return true;
}

async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
  const method = request.method || "GET";
  if (method === "OPTIONS") { response.writeHead(204, corsHeaders()); response.end(); return; }
  try {
    // This local API never needs the untrusted Host header to resolve paths.
    const url = new URL(request.url || "/", "http://127.0.0.1");
    const parts = url.pathname.split("/").filter(Boolean);
    if (method === "GET" && url.pathname === "/api/health") return json(response, 200, { ok: true });
    if (method === "GET" && url.pathname === "/api/models") return json(response, 200, {
      provider: configuredProvider(),
      selectedModelId: activeSelectableModels().some((model) => model.id === configuredModelId()) ? configuredModelId() : activeSelectableModels()[0]!.id,
      models: activeSelectableModels(),
    });
    if (method === "GET" && url.pathname === "/api/cases") return json(response, 200, { cases: selectedCases() });
    if (method === "GET" && url.pathname === "/api/databases") return json(response, 200, { databases: discoverDatabases().map(({ id, name, path }) => ({ id, name, path: basename(dirname(path)) + "/" + basename(path) })) });
    if (method === "GET" && parts.length === 4 && parts[0] === "api" && parts[1] === "databases" && parts[3] === "schema") {
      const db = databaseFor(parts[2]);
      return json(response, 200, transformSchema(db.id, new ReadonlySqliteDatabase(db.path)));
    }
    if (method === "GET" && parts.length === 4 && parts[0] === "api" && parts[1] === "databases" && parts[3] === "sample") {
      const db = databaseFor(parts[2]);
      const table = url.searchParams.get("table");
      if (!table) throw new HttpError(400, "table is required.");
      const limit = rowLimit(url.searchParams.get("limit"), 10, 20, "limit");
      const result = new ReadonlySqliteDatabase(db.path).getSampleRows(table, limit);
      return json(response, 200, result);
    }
    if (method === "GET" && url.pathname === "/api/history") return json(response, 200, { history: history.map((item) => ({ ...item, run: publicRun(item.run) })) });
    if (method === "DELETE" && parts.length === 3 && parts[0] === "api" && parts[1] === "history") {
      const index = history.findIndex((item) => item.id === parts[2]);
      if (index !== -1) history.splice(index, 1);
      return json(response, 200, { ok: true });
    }
    if (method === "POST" && url.pathname === "/api/sql/execute") return await executeSqlEndpoint(request, response);
    if (method === "POST" && url.pathname === "/api/sql/validate") return await validateSqlEndpoint(request, response);
    if (method === "POST" && (url.pathname === "/api/query" || url.pathname === "/api/query/stream")) return await runQueryStream(request, response);
    if (method === "GET" && parts[0] !== "api" && serveFrontend(url.pathname, response)) return;
    return json(response, 404, httpErrorBody("Not found", 404));
  } catch (error) {
    const status = error instanceof HttpError ? error.status : 500;
    json(response, status, httpErrorBody(error instanceof HttpError ? error : status >= 500 ? "The request could not be completed." : error, status));
  }
}

export const server = createServer((request, response) => { void handle(request, response); });

// tsx may execute this module through its loader entrypoint, so argv[1] is
// not a reliable "main module" check. The explicit opt-out keeps imports
// testable while making `pnpm web:server` always start the local API.
if (process.env.NL2SQL_WEB_NO_LISTEN !== "1") {
  server.listen(port, "127.0.0.1", () => console.log(`NL2SQL Web API listening at http://127.0.0.1:${port}`));
}

