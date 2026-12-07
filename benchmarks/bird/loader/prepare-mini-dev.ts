import { parseArgs } from "node:util";
import {
  BIRD_SELECTION_SEED,
  createBirdSelectionManifest,
  loadBirdMiniDev,
  writeSelectedCases,
} from "../../../src/evaluation/bird.js";

const { values } = parseArgs({
  options: {
    "data-dir": { type: "string" },
    output: { type: "string", default: "benchmarks/bird/selected_cases.json" },
    revision: { type: "string" },
    "smoke-only": { type: "boolean", default: false },
  },
});

try {
  const artifacts = loadBirdMiniDev({
    dataRoot: values["data-dir"],
    datasetRevision: values.revision,
  });
  const counts = values["smoke-only"]
    ? { moderate: 2, challenging: 2 }
    : { moderate: 8, challenging: 8 };
  const manifest = createBirdSelectionManifest(artifacts, counts, BIRD_SELECTION_SEED);
  await writeSelectedCases(values.output!, manifest);

  const missingDatabases = artifacts.cases.filter((item) => !item.databasePath).length;
  console.log(`Wrote ${manifest.cases.length} BIRD cases to ${values.output}.`);
  console.log(`Dataset revision: ${manifest.dataset.revision}`);
  if (missingDatabases > 0) {
    console.warn(`${missingDatabases} BIRD cases have no local SQLite database path; evaluation cannot run until databases are present.`);
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  console.error("Guidance: clone or unpack the official BIRD Mini-Dev artifacts locally, then run:");
  console.error("  pnpm prepare:bird -- --data-dir <path-to-mini_dev> --revision <official-commit-or-release>");
  console.error("Expected: mini_dev_sqlite.json (or mini_dev.json/dev.json), SQLite databases, and either official difficulty fields or difficulty.json.");
  process.exitCode = 1;
}
