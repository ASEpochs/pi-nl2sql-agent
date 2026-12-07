import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "dotenv";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const credentialNames = ["AOKAPI_API_KEY", "SILICONFLOW_API_KEY"];
const selectionNames = ["PI_NL2SQL_PROVIDER", "PI_NL2SQL_MODEL", "AOKAPI_BASE_URL", "SILICONFLOW_BASE_URL"];

export function loadProjectEnv(env = process.env, file = resolve(root, ".env")) {
  let parsed;
  try {
    parsed = parse(readFileSync(file));
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  // An explicitly configured file owns provider selection, including the
  // inactive key. Otherwise inherited credentials can silently win or conflict.
  if (credentialNames.some((name) => parsed[name]?.trim())) {
    for (const name of [...credentialNames, ...selectionNames]) delete env[name];
  }
  for (const [name, value] of Object.entries(parsed)) {
    if (env[name] === undefined) env[name] = value;
  }
}

loadProjectEnv();
