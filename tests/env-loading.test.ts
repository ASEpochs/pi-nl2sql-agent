import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadProjectEnv } from "../src/load-env.mjs";

test("local active key overrides inherited provider settings and supports switching", () => {
  const directory = mkdtempSync(join(tmpdir(), "pi-env-"));
  const file = join(directory, ".env");
  try {
    const env: NodeJS.ProcessEnv = {
      AOKAPI_API_KEY: "inherited-a",
      SILICONFLOW_API_KEY: "inherited-s",
      PI_NL2SQL_PROVIDER: "siliconflow",
      PI_NL2SQL_MODEL: "old-model",
      AOKAPI_BASE_URL: "https://old.example/v1",
      NL2SQL_WEB_PORT: "8888",
    };
    writeFileSync(file, "AOKAPI_API_KEY=file-a\n# SILICONFLOW_API_KEY=file-s\nNL2SQL_WEB_PORT=8787\n");
    loadProjectEnv(env, file);
    assert.equal(env.AOKAPI_API_KEY, "file-a");
    assert.equal(env.SILICONFLOW_API_KEY, undefined);
    assert.equal(env.PI_NL2SQL_PROVIDER, undefined);
    assert.equal(env.PI_NL2SQL_MODEL, undefined);
    assert.equal(env.AOKAPI_BASE_URL, undefined);
    assert.equal(env.NL2SQL_WEB_PORT, "8888");

    writeFileSync(file, "# AOKAPI_API_KEY=file-a\nSILICONFLOW_API_KEY=file-s\n");
    loadProjectEnv(env, file);
    assert.equal(env.AOKAPI_API_KEY, undefined);
    assert.equal(env.SILICONFLOW_API_KEY, "file-s");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("environment-only credentials remain supported when the file has no active key", () => {
  const directory = mkdtempSync(join(tmpdir(), "pi-env-"));
  const file = join(directory, ".env");
  try {
    writeFileSync(file, "# AOKAPI_API_KEY=inactive\n");
    const env: NodeJS.ProcessEnv = { AOKAPI_API_KEY: "external", PI_NL2SQL_PROVIDER: "aokapi" };
    loadProjectEnv(env, file);
    assert.equal(env.AOKAPI_API_KEY, "external");
    assert.equal(env.PI_NL2SQL_PROVIDER, "aokapi");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
