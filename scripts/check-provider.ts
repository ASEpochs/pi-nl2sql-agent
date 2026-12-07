import "../src/load-env.mjs";
import { checkProviderAccess } from "../src/agent/provider-preflight.js";

try {
  const result = await checkProviderAccess();
  console.log(JSON.stringify(result, null, 2));
  if (!result.modelListed) process.exitCode = 1;
} catch (error) {
  console.error((error instanceof Error ? error.message : String(error)).replace(/sk-[\w-]+/gu, "<redacted>"));
  process.exitCode = 1;
}
