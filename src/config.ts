import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { Model } from "@earendil-works/pi-ai";
import { z } from "zod";

const moduleDirectory = dirname(fileURLToPath(import.meta.url));

export const projectRoot = resolve(moduleDirectory, "..");
export const modelsConfigPath = resolve(projectRoot, "configs", "models.json");
export const experimentConfigPath = resolve(projectRoot, "configs", "experiment.json");
export const skillsDirectory = resolve(projectRoot, "skills");
export const defaultModelId = "Qwen/Qwen3.5-35B-A3B";
export const flashModelId = "deepseek-v4.1-flash";
export type ProjectProvider = "aokapi" | "siliconflow";

/** Resolve credentials on the server. Commenting one key switches provider + default model. */
export function configuredProvider(env: NodeJS.ProcessEnv = process.env): ProjectProvider {
  const explicit = env.PI_NL2SQL_PROVIDER?.trim();
  if (explicit && explicit !== "aokapi" && explicit !== "siliconflow") throw new Error("PI_NL2SQL_PROVIDER must be aokapi or siliconflow.");
  if (explicit === "aokapi" || explicit === "siliconflow") return explicit;
  const active = [env.AOKAPI_API_KEY?.trim() && "aokapi", env.SILICONFLOW_API_KEY?.trim() && "siliconflow"].filter(Boolean);
  if (active.length > 1) throw new Error("Both provider keys are active. Comment one key or set PI_NL2SQL_PROVIDER explicitly.");
  return active[0] === "aokapi" ? "aokapi" : "siliconflow";
}

export function assertProviderCredential(): void {
  const keyName = configuredProvider() === "aokapi" ? "AOKAPI_API_KEY" : "SILICONFLOW_API_KEY";
  if (!process.env[keyName]?.trim()) throw new Error(`${keyName} is not set. Use a local ignored .env file or process environment.`);
}

export interface SelectableModel {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly validation: "tested" | "experimental";
  readonly tools: "verified" | "smoke-tested" | "unverified";
}

/** Keep the browser's choices narrower than the provider catalog and never
 * accept arbitrary model/provider/URL values from a request. */
export const selectableModels: readonly SelectableModel[] = [
  { id: defaultModelId, name: "Qwen3.5-35B-A3B", description: "项目当前参考模型；已验证 Thinking Off", validation: "tested", tools: "verified" },
  { id: "Qwen/Qwen3.5-27B", name: "Qwen3.5-27B", description: "实验候选；已完成单个 BIRD 真实工具调用冒烟，准确率与速度尚未基准验证", validation: "experimental", tools: "smoke-tested" },
  { id: "Qwen/Qwen3.5-9B", name: "Qwen3.5-9B", description: "小参数量实验候选；速度可能更快，复杂题准确率待测", validation: "experimental", tools: "unverified" },
  { id: "deepseek-ai/DeepSeek-V3.2", name: "DeepSeek-V3.2", description: "实验候选；平台可用性、思考开关与工具兼容性待测", validation: "experimental", tools: "unverified" },
  { id: "Qwen/Qwen3-30B-A3B-Instruct-2507", name: "Qwen3-30B-A3B-Instruct-2507", description: "指令模型实验候选；工具兼容性待测", validation: "experimental", tools: "unverified" },
  { id: "Qwen/Qwen2.5-32B-Instruct", name: "Qwen2.5-32B-Instruct", description: "指令模型实验候选；工具兼容性待测", validation: "experimental", tools: "unverified" },
  { id: flashModelId, name: "DeepSeek V4.1 Flash", description: "AOKAPI；请求 thinking.type=disabled；在线通道及基准结果须实测", validation: "experimental", tools: "unverified" },
];

const selectableModelIds = new Set(selectableModels.map((model) => model.id));

export function activeSelectableModels(): readonly SelectableModel[] {
  return selectableModels.filter((model) => (model.id === flashModelId ? "aokapi" : "siliconflow") === configuredProvider());
}

export function resolveSelectableModelId(value: unknown, fallback = configuredModelId()): string {
  if (value === undefined || value === null || value === "") return selectableModelIds.has(fallback) ? fallback : defaultModelId;
  if (typeof value !== "string" || !selectableModelIds.has(value)) {
    throw new Error("Unknown model selection. Choose a model from the server-provided catalog.");
  }
  return value;
}

const positiveInteger = z.number().int().positive();
const experimentConfigSchema = z.object({
  dataset: z.object({
    name: z.string().min(1),
    source: z.string().url(),
    version: z.string().min(1),
    provenance: z.string().min(1).optional(),
    seed: z.number().int(),
    databaseDialect: z.literal("sqlite"),
  }).strict(),
  selection: z.object({
    moderate: positiveInteger,
    challenging: positiveInteger,
    smokePerDifficulty: positiveInteger,
  }).strict(),
  limits: z.object({
    maxModelRequestsPerCase: positiveInteger,
    modelRequestTimeoutMs: positiveInteger,
    caseTimeoutMs: positiveInteger,
    maxToolCallsPerCase: positiveInteger,
    maxRepairRounds: z.number().int().nonnegative(),
    queryTimeoutMs: positiveInteger,
    maxResultRows: positiveInteger,
    maxToolChars: positiveInteger,
  }).strict(),
}).strict();

export type ExperimentConfig = z.infer<typeof experimentConfigSchema>;

export function loadExperimentConfig(path = experimentConfigPath): ExperimentConfig {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Unable to read experiment configuration at ${path}: ${detail}`);
  }
  const result = experimentConfigSchema.safeParse(parsed);
  if (!result.success) {
    throw new Error(`Invalid experiment configuration at ${path}: ${result.error.issues.map((issue) => issue.message).join("; ")}`);
  }
  return result.data;
}

export const experimentConfig = loadExperimentConfig();
export const maxModelRequests = experimentConfig.limits.maxModelRequestsPerCase;
export const maxToolCalls = experimentConfig.limits.maxToolCallsPerCase;
export const modelRequestTimeoutMs = experimentConfig.limits.modelRequestTimeoutMs;
export const caseTimeoutMs = experimentConfig.limits.caseTimeoutMs;

export function configuredModelId(): string {
  return process.env.PI_NL2SQL_MODEL?.trim() || (configuredProvider() === "aokapi" ? flashModelId : defaultModelId);
}

export async function createProjectModelRuntime(): Promise<ModelRuntime> {
  if (!existsSync(modelsConfigPath)) {
    throw new Error(`Pi model configuration is missing: ${modelsConfigPath}`);
  }
  assertProviderCredential();
  const runtime = await ModelRuntime.create({ modelsPath: modelsConfigPath, refreshOnCreate: false });
  // Overrides contain env references, never literal credentials or temporary secret files.
  const provider = configuredProvider();
  const baseUrl = process.env[provider === "aokapi" ? "AOKAPI_BASE_URL" : "SILICONFLOW_BASE_URL"]?.trim();
  if (baseUrl) {
    const url = new URL(baseUrl);
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) throw new Error("Provider base URL must be HTTPS without credentials, query, or fragment.");
    runtime.registerProvider(provider, { baseUrl: baseUrl.replace(/\/$/u, "") });
  }
  return runtime;
}

export function getConfiguredModel(runtime: ModelRuntime, requestedModelId = configuredModelId()): Model<any> {
  const fullId = resolveSelectableModelId(requestedModelId);
  const selectedProvider = fullId === flashModelId ? "aokapi" : "siliconflow";
  if (selectedProvider !== configuredProvider()) throw new Error("The selected model belongs to a different provider. Switch the active key in .env and restart the server.");
  const configuredProviderPrefix = `${selectedProvider}/`;
  const [provider, modelId] = fullId.startsWith(configuredProviderPrefix)
    ? [selectedProvider, fullId.slice(configuredProviderPrefix.length)]
    : [selectedProvider, fullId];
  const model = runtime.getModel(provider, modelId);
  if (!model) {
    throw new Error(
      `Model ${fullId} was not found in ${modelsConfigPath}.`,
    );
  }
  return model;
}
