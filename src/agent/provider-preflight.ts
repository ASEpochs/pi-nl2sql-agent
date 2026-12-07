import { configuredModelId, configuredProvider, assertProviderCredential } from "../config.js";

/** A non-billable catalog check prevents an entire benchmark of rejected calls. */
export async function checkProviderAccess(modelId = configuredModelId()) {
  assertProviderCredential();
  const provider = configuredProvider();
  const baseUrl = process.env[provider === "aokapi" ? "AOKAPI_BASE_URL" : "SILICONFLOW_BASE_URL"]?.trim()
    || (provider === "aokapi" ? "https://aokapi.com/v1" : "https://api.siliconflow.cn/v1");
  const key = process.env[provider === "aokapi" ? "AOKAPI_API_KEY" : "SILICONFLOW_API_KEY"]!;
  const url = new URL(`${baseUrl.replace(/\/$/u, "")}/models`);
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) throw new Error("Provider catalog URL must use HTTPS without embedded credentials.");
  const response = await fetch(url, { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw new Error(`Provider catalog check failed (HTTP ${response.status}); no benchmark calls were sent.`);
  const body = await response.json() as { data?: Array<{ id?: string }> };
  if (!Array.isArray(body.data)) throw new Error("Provider returned an invalid model catalog.");
  return { checkedAt: new Date().toISOString(), provider, baseUrl, requestedModel: modelId,
    modelListed: body.data.some((model) => model.id === modelId), availableModelIds: body.data.map((model) => model.id).filter(Boolean) };
}

export async function assertModelAvailable(modelId = configuredModelId()): Promise<void> {
  const access = await checkProviderAccess(modelId);
  if (!access.modelListed) throw new Error(`Model ${modelId} is absent from the active key's model catalog. Check the key's provider group. No benchmark calls were sent. If your provider intentionally hides usable models, pass --skip-preflight.`);
}
