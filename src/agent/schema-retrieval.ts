import type { TableSchema } from "../database/readonly-sqlite.js";

const stop = new Set("the a an and or of in on for to by with is are was were what which list show find give number count total average percentage percent name id date year value type from table".split(" "));
const words = (text: string): string[] => (text.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase().match(/[a-z0-9]+/g) ?? [])
  .filter((word) => word.length >= 3 && !stop.has(word))
  .map((word) => word.length > 3 && word.endsWith("s") && !word.endsWith("ss") ? word.slice(0, -1) : word);

const genericColumns = new Set(["id", "name", "description", "value", "type", "number", "date", "year"]);
function mentionsIdentifier(text: string, identifier: string): boolean {
  const escaped = identifier.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+");
  return new RegExp(`(?<![a-z0-9_])${escaped}(?![a-z0-9_])`, "iu").test(text);
}

/** Local lexical retrieval with FK paths. Fall back to the full catalog when evidence is weak. */
export function retrieveSchema(tables: readonly TableSchema[], question: string, evidence: string): readonly TableSchema[] {
  if (tables.length < 3) return tables;
  const query = new Set(words(`${question} ${evidence}`));
  const scores = tables.map((table) => {
    const tableWords = words(table.table);
    const nameScore = tableWords.filter((word) => query.has(word)).length * 3;
    const columnWords = new Set(table.columns.flatMap((column) => words(column.name)));
    const columnScore = [...columnWords].filter((word) => query.has(word)).length;
    return { table, score: nameScore + columnScore };
  }).filter((item) => item.score >= 2).sort((a, b) => b.score - a.score || a.table.table.localeCompare(b.table.table));
  // Explicit column mentions must survive table-score thresholds, including
  // short laboratory/code identifiers and fields owned by a low-scoring table.
  // Bound ambiguous ownership so common columns do not pull in the whole DB.
  const owners = new Map<string, Set<string>>();
  for (const table of tables) for (const column of table.columns) {
    const name = column.name.toLowerCase();
    if (genericColumns.has(name)) continue;
    const matches = owners.get(name) ?? new Set<string>();
    matches.add(table.table);
    owners.set(name, matches);
  }
  const required = new Set<string>();
  for (const table of tables) for (const column of table.columns) {
    const matches = owners.get(column.name.toLowerCase());
    if (matches && matches.size <= 3 && mentionsIdentifier(`${question}\n${evidence}`, column.name)) required.add(table.table);
  }
  if (!scores.length && !required.size) return tables;
  const threshold = Math.max(2, Math.ceil((scores[0]?.score ?? 0) * 0.4));
  const selected = new Set(scores.filter((item) => item.score >= threshold).slice(0, 5).map((item) => item.table.table));
  required.forEach((name) => selected.add(name));
  const graph = new Map(tables.map((table) => [table.table, new Set<string>()]));
  for (const table of tables) for (const key of table.foreignKeys) {
    if (graph.has(key.table)) { graph.get(table.table)!.add(key.table); graph.get(key.table)!.add(table.table); }
  }
  const seeds = [...selected];
  for (let i = 1; i < seeds.length; i++) {
    const queue: string[][] = [[seeds[0]!]];
    const seen = new Set([seeds[0]!]);
    while (queue.length) {
      const path = queue.shift()!;
      const current = path[path.length - 1]!;
      if (current === seeds[i]) { path.forEach((name) => selected.add(name)); break; }
      for (const next of graph.get(current) ?? []) if (!seen.has(next)) { seen.add(next); queue.push([...path, next]); }
    }
  }
  const result = tables.filter((table) => selected.has(table.table));
  return result.length && result.length < tables.length ? result : tables;
}
