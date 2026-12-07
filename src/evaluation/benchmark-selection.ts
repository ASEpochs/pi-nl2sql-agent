import type { BirdCase, SelectedBirdCase } from "./bird.js";

/** A manifest selects identities only; prompts always come from the safe dataset loader. */
export function resolveBenchmarkManifest(value: unknown, cases: readonly BirdCase[]): SelectedBirdCase[] {
  const manifest = value as { cases?: Array<{ id?: unknown }> } | null;
  if (!manifest || !Array.isArray(manifest.cases) || !manifest.cases.length) throw new Error("Selection manifest must contain a nonempty cases array.");
  const catalog = new Map(cases.map((item) => [item.id, item]));
  const seen = new Set<string>();
  return manifest.cases.map((entry) => {
    if (!entry || typeof entry.id !== "string" || seen.has(entry.id)) throw new Error("Selection manifest must contain unique string case IDs.");
    seen.add(entry.id);
    const item = catalog.get(entry.id);
    if (!item?.databasePath) throw new Error(`Unknown case or unavailable SQLite database: ${entry.id}`);
    const { databasePath: _databasePath, ...safe } = item;
    return safe;
  });
}
