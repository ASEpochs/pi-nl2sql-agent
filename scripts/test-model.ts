import "../src/load-env.mjs";
import { DefaultResourceLoader, SessionManager, SettingsManager, createAgentSession, getAgentDir, defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "@earendil-works/pi-ai";
import { assertProviderCredential, createProjectModelRuntime, getConfiguredModel, projectRoot } from "../src/config.js";
import { payloadHasThinkingOff } from "../src/agent/thinking-off.js";
import { withModelRequestTimeout } from "../src/agent/model-request-timeout.js";

function validateAssistantUsage(messages: readonly { usage?: unknown }[]): number {
  let totalTokens = 0;
  for (const [index, message] of messages.entries()) {
    if (typeof message.usage !== "object" || message.usage === null || Array.isArray(message.usage)) {
      throw new Error(`Assistant response ${index + 1} is missing a valid API usage object.`);
    }
    const usage = message.usage as Record<string, unknown>;
    for (const field of ["input", "output", "totalTokens"] as const) {
      const value = usage[field];
      if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
        throw new Error(`Assistant response ${index + 1} API usage.${field} must be a non-negative finite number.`);
      }
    }
    const input = usage.input as number;
    const output = usage.output as number;
    const responseTokens = usage.totalTokens as number;
    // Pi may include cache reads/writes in totalTokens in addition to input and output.
    if (responseTokens < input + output) {
      throw new Error(`Assistant response ${index + 1} API usage.totalTokens is smaller than input + output.`);
    }
    totalTokens += responseTokens;
    if (!Number.isFinite(totalTokens)) {
      throw new Error("Accumulated API usage.totalTokens must be finite.");
    }
  }
  if (totalTokens <= 0) {
    throw new Error("Accumulated API usage.totalTokens must be greater than zero.");
  }
  return totalTokens;
}

assertProviderCredential();

const payloads: unknown[] = [];
let toolCalls = 0;
const echoTool = defineTool({
  name: "echo_for_smoke_test",
  label: "Echo smoke test",
  description: "Return one supplied short string. Use only to validate a tool-call round trip.",
  parameters: Type.Object({ value: Type.String({ minLength: 1, maxLength: 32 }) }),
  execute: async (_id, params) => {
    toolCalls += 1;
    return { content: [{ type: "text" as const, text: `ECHO:${params.value}` }], details: { value: params.value } };
  },
});

const runtime = withModelRequestTimeout(await createProjectModelRuntime(), 60_000, 3);
const loader = new DefaultResourceLoader({
  cwd: projectRoot,
  agentDir: getAgentDir(),
  noContextFiles: true,
  noExtensions: true,
  noPromptTemplates: true,
  noThemes: true,
  systemPrompt: "Complete this small tool round-trip test. Follow the user's requested output exactly.",
  extensionFactories: [(pi) => {
    pi.registerTool(echoTool);
    pi.on("before_provider_request", (event) => {
      payloads.push(event.payload);
      return undefined;
    });
  }],
});
await loader.reload();
const { session } = await createAgentSession({
  cwd: projectRoot,
  modelRuntime: runtime,
  model: getConfiguredModel(runtime),
  thinkingLevel: "off",
  resourceLoader: loader,
  sessionManager: SessionManager.inMemory(projectRoot),
  settingsManager: SettingsManager.inMemory({ retry: { enabled: false }, compaction: { enabled: false } }),
  noTools: "builtin",
  tools: ["echo_for_smoke_test"],
});

try {
  await session.prompt("Call echo_for_smoke_test with value `ping`, then reply with exactly ECHO_OK.");
  const assistants = session.messages.filter((message): message is Extract<typeof message, { role: "assistant" }> => message.role === "assistant");
  const response = assistants.flatMap((message) => message.content)
    .filter((content): content is Extract<typeof content, { type: "text" }> => content.type === "text")
    .map((content) => content.text).join("");
  const thinkingBlocks = assistants.flatMap((message) => message.content).filter((content) => content.type === "thinking");
  const failed = assistants.find((message) => message.stopReason === "error" || message.stopReason === "aborted");
  if (failed) throw new Error(failed.errorMessage || "Provider request failed.");
  const usage = validateAssistantUsage(assistants);
  const thinkingOffPayload = payloads.length > 0 && payloads.every(payloadHasThinkingOff);
  if (!thinkingOffPayload) throw new Error("Pi provider payload did not explicitly disable thinking.");
  if (thinkingBlocks.length > 0) throw new Error("Provider returned thinking blocks although Thinking Off was requested.");
  if (toolCalls < 1) throw new Error("The model did not complete the extension tool-call round trip.");
  if (!response.includes("ECHO_OK")) throw new Error("Unexpected smoke-test final response.");
  console.log(JSON.stringify({ ok: true, thinkingOffPayload, toolCalls, totalTokens: usage, requests: payloads.length }));
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`Model smoke test failed: ${message.replace(/sk-[A-Za-z0-9_-]+/g, "<redacted-api-key>")}`);
  process.exitCode = 1;
} finally {
  session.dispose();
}
