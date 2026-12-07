import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

export const BIRD_MINI_DEV_REPOSITORY = "https://github.com/bird-bench/mini_dev";
export const BIRD_SELECTION_SEED = 2026;

export type BirdDifficulty = "moderate" | "challenging";
type OfficialBirdDifficulty = "simple" | BirdDifficulty;
type AnyRecord = Record<string, unknown>;

export interface BirdDifficultySource {
  readonly kind: "question-record" | "official-difficulty-metadata";
  readonly file: string;
  readonly field: string;
}

export interface BirdDatasetSource {
  readonly name: "BIRD Mini-Dev";
  readonly repository: string;
  readonly revision: string;
  readonly localRoot: string;
  readonly questionFile: string;
}

/** This is the only BIRD task shape allowed to enter an agent prompt/session. */
export interface BirdCase {
  readonly id: string;
  readonly dbId: string;
  readonly databasePath?: string;
  readonly difficulty: BirdDifficulty;
  readonly question: string;
  readonly evidence: string;
  readonly datasetSource: BirdDatasetSource;
  readonly difficultySource: BirdDifficultySource;
}

export interface BirdMiniDevArtifacts {
  readonly root: string;
  readonly questionFile: string;
  readonly databaseDirectory?: string;
  readonly difficultyMetadataFile?: string;
  readonly datasetSource: BirdDatasetSource;
  readonly cases: readonly BirdCase[];
}

export interface BirdSelectionCounts {
  readonly moderate: number;
  readonly challenging: number;
}

export interface SelectedBirdCase {
  readonly id: string;
  readonly dbId: string;
  readonly difficulty: BirdDifficulty;
  readonly question: string;
  readonly evidence: string;
  readonly datasetSource: BirdDatasetSource;
  readonly difficultySource: BirdDifficultySource;
}

export interface BirdSelectionManifest {
  readonly schemaVersion: 1;
  readonly generatedAt: string;
  readonly seed: number;
  readonly selection: BirdSelectionCounts;
  readonly dataset: BirdDatasetSource;
  readonly cases: readonly SelectedBirdCase[];
}

export interface LoadBirdMiniDevOptions {
  /** A Mini-Dev checkout or a directory containing its JSON and SQLite artifacts. */
  readonly dataRoot?: string;
  readonly datasetRevision?: string;
  readonly repository?: string;
}

export interface BirdEvaluationReference {
  readonly id: string;
  readonly dbId: string;
  /** Keep this object in the evaluator only. Never add it to BirdCase or a prompt. */
  readonly referenceSql: string;
}

export interface SqlResult {
  readonly columnCount: number;
  readonly rows: readonly (readonly unknown[])[];
  readonly elapsedMs: number;
}

export interface BirdSqlEvaluation {
  readonly correct: boolean;
  readonly predicted: SqlResult | null;
  readonly reference: SqlResult | null;
  readonly error?: string;
}

export interface EvaluateBirdSqlOptions {
  readonly databasePath: string;
  readonly predictedSql: string;
  readonly referenceSql: string;
  /** SQLite busy timeout. It does not interrupt a CPU-bound query. */
  readonly busyTimeoutMs?: number;
  /** Local safety cap (default 50,000 rows); official BIRD EX has no row cap. Oversized results error rather than truncate. */
  readonly maxRows?: number;
  /** Nonofficial diagnostic mode: compare row sequence and column count instead of BIRD's result sets. */
  readonly orderSensitive?: boolean;
}

const QUESTION_FILE_NAMES = ["mini_dev_sqlite.json", "mini_dev.json", "dev.json", "bird_mini_dev.json"];
const DIFFICULTY_FILE_NAMES = [
  "difficulty.json",
  "difficulty_labels.json",
  "mini_dev_difficulty.json",
  "dev_difficulty.json",
];
const DATABASE_DIRECTORY_NAMES = ["mini_dev_databases", "dev_databases", "databases", "database"];
const ID_FIELDS = ["question_id", "id", "instance_id"] as const;
const DB_ID_FIELDS = ["db_id", "database_id", "dbId"] as const;
const QUESTION_FIELDS = ["question", "nl_question"] as const;
const EVIDENCE_FIELDS = ["evidence", "external_knowledge"] as const;
const REFERENCE_SQL_FIELDS = ["SQL", "sql", "gold_sql", "reference_sql"] as const;

/**
 * Finds and loads a local BIRD Mini-Dev checkout. This function intentionally
 * produces prompt-safe cases only; reference SQL is loaded by a separate API.
 */
export function loadBirdMiniDev(options: LoadBirdMiniDevOptions = {}): BirdMiniDevArtifacts {
  const root = locateBirdMiniDevRoot(options.dataRoot);
  const questionFile = findFirstFile(root, QUESTION_FILE_NAMES);
  if (!questionFile) {
    throw new Error(
      `No BIRD Mini-Dev question file found below ${root}. Expected one of: ${QUESTION_FILE_NAMES.join(", ")}.`,
    );
  }

  const records = extractRecords(readJson(questionFile), questionFile);
  const difficultyFile = findDifficultyMetadataFile(root);
  const metadataDifficulty = difficultyFile
    ? loadOfficialDifficultyMetadata(difficultyFile)
    : new Map<string, { difficulty: OfficialBirdDifficulty; field: string }>();
  const databaseDirectory = findFirstDirectory(root, DATABASE_DIRECTORY_NAMES);
  const datasetSource: BirdDatasetSource = {
    name: "BIRD Mini-Dev",
    repository: options.repository ?? BIRD_MINI_DEV_REPOSITORY,
    revision: options.datasetRevision ?? discoverRevision(root) ?? "unrecorded",
    localRoot: root,
    questionFile,
  };

  const cases = records.flatMap((record, index) => {
    const id = requiredString(record, ID_FIELDS, questionFile, index);
    const dbId = requiredString(record, DB_ID_FIELDS, questionFile, index);
    const question = requiredString(record, QUESTION_FIELDS, questionFile, index);
    const evidence = optionalString(record, EVIDENCE_FIELDS) ?? "";
    const recordDifficulty = readRecordDifficulty(record);
    const metadata = metadataDifficulty.get(id);
    const officialDifficulty = recordDifficulty?.difficulty ?? metadata?.difficulty;

    if (!officialDifficulty) {
      throw new Error(
        `BIRD record ${id} has no verified official difficulty label. ` +
          "Add a supported official difficulty metadata file or use a dataset release containing the documented difficulty field.",
      );
    }
    // Simple records are deliberately excluded, but their official label is not an error.
    if (officialDifficulty === "simple") return [];

    const difficultySource: BirdDifficultySource = recordDifficulty
      ? { kind: "question-record", file: questionFile, field: recordDifficulty.field }
      : {
          kind: "official-difficulty-metadata",
          file: difficultyFile!,
          field: metadata!.field,
        };

    return [{
      id,
      dbId,
      databasePath: databaseDirectory ? findBirdDatabase(databaseDirectory, dbId) : undefined,
      difficulty: officialDifficulty,
      question,
      evidence,
      datasetSource,
      difficultySource,
    } satisfies BirdCase];
  });

  return {
    root,
    questionFile,
    databaseDirectory,
    difficultyMetadataFile: difficultyFile,
    datasetSource,
    cases,
  };
}

/** Searches the standard BIRD directory layouts without downloading any data. */
export function locateBirdMiniDevRoot(explicitRoot?: string): string {
  const configured = [explicitRoot, process.env.BIRD_MINI_DEV_DIR, process.env.BIRD_DATA_DIR]
    .filter((value): value is string => Boolean(value))
    .map((value) => resolve(value));
  const projectCandidates = [
    resolve(process.cwd(), "benchmarks", "bird", "data", "mini_dev"),
    resolve(process.cwd(), "benchmarks", "bird", "data"),
    resolve(process.cwd(), "data", "bird", "mini_dev"),
  ];
  const candidates = [...new Set([...configured, ...projectCandidates])];

  for (const candidate of candidates) {
    if (!existsSync(candidate) || !statSync(candidate).isDirectory()) continue;
    for (const root of miniDevRootCandidates(candidate)) {
      if (findFirstFile(root, QUESTION_FILE_NAMES)) return root;
    }
  }

  throw new Error(
    "BIRD Mini-Dev was not found locally. Set BIRD_MINI_DEV_DIR to an existing official Mini-Dev checkout, " +
      "or place its artifacts under benchmarks/bird/data/mini_dev. The preparation script does not download the dataset.",
  );
}

/**
 * Deterministically selects cases while giving each database one turn before a
 * second case from the same database is used. It never reads or returns gold SQL.
 */
export function selectBirdCases(
  cases: readonly BirdCase[],
  counts: BirdSelectionCounts = { moderate: 8, challenging: 8 },
  seed = BIRD_SELECTION_SEED,
): SelectedBirdCase[] {
  validateSelectionCounts(counts);
  const selected: SelectedBirdCase[] = [];

  for (const difficulty of ["moderate", "challenging"] as const) {
    const candidates = cases.filter((item) => item.difficulty === difficulty);
    const required = counts[difficulty];
    if (candidates.length < required) {
      throw new Error(`Need ${required} official ${difficulty} cases, but only ${candidates.length} were found.`);
    }
    selected.push(...selectDiverseCases(candidates, required, seedForDifficulty(seed, difficulty)));
  }

  return selected.map(toSelectedBirdCase);
}

export function createBirdSelectionManifest(
  artifacts: BirdMiniDevArtifacts,
  counts: BirdSelectionCounts = { moderate: 8, challenging: 8 },
  seed = BIRD_SELECTION_SEED,
): BirdSelectionManifest {
  return {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    seed,
    selection: counts,
    dataset: artifacts.datasetSource,
    cases: selectBirdCases(artifacts.cases, counts, seed),
  };
}

export async function writeSelectedCases(
  outputFile: string,
  manifest: BirdSelectionManifest,
): Promise<void> {
  await mkdir(dirname(outputFile), { recursive: true });
  await writeFile(outputFile, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
}

/**
 * Returns references for execution evaluation only. Do not call this in agent
 * construction code and do not serialize its output alongside agent inputs.
 */
export function loadBirdEvaluationReferences(
  artifacts: Pick<BirdMiniDevArtifacts, "questionFile">,
  caseIds: readonly string[],
): Map<string, BirdEvaluationReference> {
  const requested = new Set(caseIds);
  const references = new Map<string, BirdEvaluationReference>();
  const records = extractRecords(readJson(artifacts.questionFile), artifacts.questionFile);

  for (let index = 0; index < records.length; index += 1) {
    const record = records[index]!;
    const id = requiredString(record, ID_FIELDS, artifacts.questionFile, index);
    if (!requested.has(id)) continue;
    const dbId = requiredString(record, DB_ID_FIELDS, artifacts.questionFile, index);
    const referenceSql = requiredString(record, REFERENCE_SQL_FIELDS, artifacts.questionFile, index);
    references.set(id, { id, dbId, referenceSql });
  }

  const missing = caseIds.filter((id) => !references.has(id));
  if (missing.length > 0) {
    throw new Error(`Reference SQL was missing for selected BIRD IDs: ${missing.join(", ")}.`);
  }
  return references;
}

/** Finds <db_id>/<db_id>.sqlite as used by BIRD, with a flat-file fallback. */
export function findBirdDatabase(databaseDirectory: string, dbId: string): string | undefined {
  const candidates = [
    join(databaseDirectory, dbId, `${dbId}.sqlite`),
    join(databaseDirectory, dbId, "sqlite", `${dbId}.sqlite`),
    join(databaseDirectory, `${dbId}.sqlite`),
    join(databaseDirectory, dbId, "database.sqlite"),
    join(databaseDirectory, dbId, "sqlite", "database.sqlite"),
  ];
  return candidates.find((candidate) => existsSync(candidate));
}

/**
 * Executes prediction and reference SQL against the same read-only SQLite file.
 * Matches official BIRD EX result-set comparison: row order and duplicates do
 * not matter. A local 50,000-row safety cap differs from the official evaluator;
 * oversized results fail rather than comparing a truncated prefix.
 */
export function evaluateBirdSql(options: EvaluateBirdSqlOptions): BirdSqlEvaluation {
  const maxRows = options.maxRows ?? 50_000;
  if (!Number.isInteger(maxRows) || maxRows <= 0) {
    throw new Error("maxRows must be a positive integer.");
  }
  try {
    const predicted = executeReadOnlySql(options.databasePath, options.predictedSql, options.busyTimeoutMs, maxRows);
    const reference = executeReadOnlySql(options.databasePath, options.referenceSql, options.busyTimeoutMs, maxRows);
    return {
      correct: equivalentResults(predicted, reference, options.orderSensitive ?? false),
      predicted,
      reference,
    };
  } catch (error) {
    return {
      correct: false,
      predicted: null,
      reference: null,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

function executeReadOnlySql(
  databasePath: string,
  sql: string,
  busyTimeoutMs: number | undefined,
  maxRows: number,
): SqlResult {
  if (!existsSync(databasePath)) throw new Error(`SQLite database does not exist: ${databasePath}`);
  assertSingleStatement(sql);

  const database = new DatabaseSync(databasePath, {
    readOnly: true,
    allowExtension: false,
    timeout: busyTimeoutMs ?? 5_000,
    returnArrays: true,
    readBigInts: true,
  });
  const startedAt = performance.now();
  try {
    const statement = database.prepare(sql);
    const columns = statement.columns();
    const rows: unknown[][] = [];
    const iterator = statement.iterate();
    for (let next = iterator.next(); !next.done; next = iterator.next()) {
      rows.push(next.value as unknown as unknown[]);
      if (rows.length > maxRows) {
        throw new Error(`Query exceeded the local safety limit of ${maxRows} rows (official BIRD EX has no row cap).`);
      }
    }
    return {
      columnCount: columns.length,
      rows,
      elapsedMs: performance.now() - startedAt,
    };
  } finally {
    database.close();
  }
}

function equivalentResults(left: SqlResult, right: SqlResult, orderSensitive: boolean): boolean {
  if (orderSensitive) {
    if (left.columnCount !== right.columnCount || left.rows.length !== right.rows.length) return false;
    return left.rows.every((row, index) => serializeRow(row) === serializeRow(right.rows[index]!));
  }
  const leftRows = new Set(left.rows.map(serializeRow));
  const rightRows = new Set(right.rows.map(serializeRow));
  if (leftRows.size !== rightRows.size) return false;
  for (const row of leftRows) {
    if (!rightRows.has(row)) return false;
  }
  return true;
}

function serializeRow(row: readonly unknown[]): string {
  return JSON.stringify(row.map(serializeValue));
}

function serializeValue(value: unknown): unknown {
  if (value === null) return ["null"];
  if (typeof value === "number") return ["number", Number.isNaN(value) ? "NaN" : String(value)];
  if (typeof value === "bigint") return ["number", value.toString()];
  if (typeof value === "string") return ["string", value];
  if (value instanceof Uint8Array) return ["blob", Buffer.from(value).toString("hex")];
  return [typeof value, String(value)];
}

function assertSingleStatement(sql: string): void {
  if (!sql.trim()) throw new Error("SQL is empty.");
  let quote: "'" | '"' | "`" | null = null;
  let lineComment = false;
  let blockComment = false;
  let terminatorSeen = false;
  for (let index = 0; index < sql.length; index += 1) {
    const char = sql[index]!;
    const next = sql[index + 1];
    if (lineComment) {
      if (char === "\n") lineComment = false;
      continue;
    }
    if (blockComment) {
      if (char === "*" && next === "/") {
        blockComment = false;
        index += 1;
      }
      continue;
    }
    if (quote) {
      if (char === quote) {
        if (next === quote) index += 1;
        else quote = null;
      }
      continue;
    }
    if (char === "-" && next === "-") {
      lineComment = true;
      index += 1;
      continue;
    }
    if (char === "/" && next === "*") {
      blockComment = true;
      index += 1;
      continue;
    }
    if (char === "'" || char === '"' || char === "`") {
      quote = char;
      continue;
    }
    if (char === ";") {
      terminatorSeen = true;
      continue;
    }
    if (terminatorSeen && !/\s/.test(char)) {
      throw new Error("Only one SQL statement is allowed for evaluation.");
    }
  }
  if (quote || blockComment) throw new Error("SQL contains an unterminated string or comment.");
}

function selectDiverseCases(cases: readonly BirdCase[], count: number, seed: number): BirdCase[] {
  const random = mulberry32(seed);
  const ranked = [...cases]
    .sort(compareCaseIdentity)
    .map((item) => ({ item, rank: random() }))
    .sort((left, right) => left.rank - right.rank || compareCaseIdentity(left.item, right.item));
  const selected: BirdCase[] = [];
  const usedDatabases = new Set<string>();
  for (const candidate of ranked) {
    if (!usedDatabases.has(candidate.item.dbId)) {
      selected.push(candidate.item);
      usedDatabases.add(candidate.item.dbId);
      if (selected.length === count) return selected;
    }
  }
  for (const candidate of ranked) {
    if (!selected.includes(candidate.item)) {
      selected.push(candidate.item);
      if (selected.length === count) return selected;
    }
  }
  return selected;
}

function seedForDifficulty(seed: number, difficulty: BirdDifficulty): number {
  return difficulty === "moderate" ? seed : (seed ^ 0x9e3779b9) >>> 0;
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state += 0x6d2b79f5;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function compareCaseIdentity(left: BirdCase, right: BirdCase): number {
  return left.id.localeCompare(right.id, "en") || left.dbId.localeCompare(right.dbId, "en");
}

function toSelectedBirdCase(item: BirdCase): SelectedBirdCase {
  const { databasePath: _databasePath, ...selected } = item;
  return selected;
}

function validateSelectionCounts(counts: BirdSelectionCounts): void {
  for (const [difficulty, value] of Object.entries(counts)) {
    if (!Number.isInteger(value) || value <= 0) {
      throw new Error(`Selection count for ${difficulty} must be a positive integer.`);
    }
  }
}

function findFirstFile(root: string, names: readonly string[]): string | undefined {
  for (const name of names) {
    const candidate = join(root, name);
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  return undefined;
}

function findFirstDirectory(root: string, names: readonly string[]): string | undefined {
  for (const name of names) {
    const candidate = join(root, name);
    if (existsSync(candidate) && statSync(candidate).isDirectory()) return candidate;
  }
  return undefined;
}

function miniDevRootCandidates(root: string): string[] {
  const relativePaths = ["", "MINIDEV", "minidev", "mini_dev_data", "data", "minidev/MINIDEV"];
  return relativePaths
    .map((relativePath) => relativePath ? join(root, relativePath) : root)
    .filter((candidate) => existsSync(candidate) && statSync(candidate).isDirectory());
}

function findDifficultyMetadataFile(root: string): string | undefined {
  const nestedRoots = [root, join(root, "metadata"), join(root, "official_metadata")];
  for (const candidateRoot of nestedRoots) {
    const file = findFirstFile(candidateRoot, DIFFICULTY_FILE_NAMES);
    if (file) return file;
  }
  return undefined;
}

function readJson(file: string): unknown {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(`Could not parse JSON file ${file}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function extractRecords(value: unknown, source: string): AnyRecord[] {
  const values = Array.isArray(value)
    ? value
    : isRecord(value)
      ? firstArray(value, ["data", "records", "items"])
      : undefined;
  if (!values || !values.every(isRecord)) {
    throw new Error(`Expected an array of BIRD records in ${source}.`);
  }
  return values;
}

function loadOfficialDifficultyMetadata(file: string): Map<string, { difficulty: OfficialBirdDifficulty; field: string }> {
  const value = readJson(file);
  const labels = new Map<string, { difficulty: OfficialBirdDifficulty; field: string }>();
  if (Array.isArray(value) || (isRecord(value) && firstArray(value, ["data", "records", "items"]))) {
    for (const [index, record] of extractRecords(value, file).entries()) {
      const id = requiredString(record, ID_FIELDS, file, index);
      const difficulty = readRecordDifficulty(record);
      if (!difficulty) {
        throw new Error(`Official difficulty metadata ${file} record ${id} lacks a supported difficulty field.`);
      }
      labels.set(id, difficulty);
    }
    return labels;
  }
  if (!isRecord(value)) throw new Error(`Expected an ID-to-difficulty object in ${file}.`);
  for (const [id, label] of Object.entries(value)) {
    const difficulty = normalizeDifficulty(label);
    if (!difficulty) {
      throw new Error(`Unsupported difficulty value for ID ${id} in ${file}.`);
    }
    labels.set(id, { difficulty, field: "<top-level-id-to-difficulty-map>" });
  }
  return labels;
}

function readRecordDifficulty(record: AnyRecord): { difficulty: OfficialBirdDifficulty; field: string } | undefined {
  for (const field of ["difficulty", "difficulty_level"] as const) {
    const difficulty = normalizeDifficulty(record[field]);
    if (difficulty) return { difficulty, field };
  }
  if (isRecord(record.metadata)) {
    for (const field of ["difficulty", "difficulty_level"] as const) {
      const difficulty = normalizeDifficulty(record.metadata[field]);
      if (difficulty) return { difficulty, field: `metadata.${field}` };
    }
  }
  return undefined;
}

function normalizeDifficulty(value: unknown): OfficialBirdDifficulty | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase();
  return normalized === "simple" || normalized === "moderate" || normalized === "challenging"
    ? normalized
    : undefined;
}

function requiredString(
  record: AnyRecord,
  fields: readonly string[],
  source: string,
  index: number,
): string {
  const value = optionalString(record, fields);
  if (!value) throw new Error(`Record ${index} in ${source} lacks one of: ${fields.join(", ")}.`);
  return value;
}

function optionalString(record: AnyRecord, fields: readonly string[]): string | undefined {
  for (const field of fields) {
    const value = record[field];
    if (typeof value === "string" && value.trim()) return value;
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
  }
  return undefined;
}

function firstArray(record: AnyRecord, fields: readonly string[]): unknown[] | undefined {
  for (const field of fields) {
    if (Array.isArray(record[field])) return record[field];
  }
  return undefined;
}

function isRecord(value: unknown): value is AnyRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function discoverRevision(root: string): string | undefined {
  try {
    const revision = execFileSync("git", ["-C", root, "rev-parse", "HEAD"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return revision || undefined;
  } catch {
    return undefined;
  }
}
