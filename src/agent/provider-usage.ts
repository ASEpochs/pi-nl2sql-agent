/** OpenAI-compatible provider Usage, independent of finalized Pi messages. */
export interface ProviderTokenUsage {
  readonly input: number | null;
  readonly inputUncached: number | null;
  readonly cacheRead: number | null;
  readonly cacheWrite: number | null;
  readonly output: number | null;
  readonly total: number | null;
  readonly reasoning: number | null;
}

export interface ProviderUsageAggregate {
  readonly usage: ProviderTokenUsage;
  readonly observedUsage: ProviderTokenUsage;
  readonly usageComplete: boolean;
  readonly usageObservedRequests: number;
  readonly missingRequestNumbers: readonly number[];
  readonly diagnostics: readonly string[];
}

export const providerUsageAccounting = "Aggregate the last actual rawUsage for each provider request, including requests whose Pi assistant message was not finalized before timeout. Input = prompt_tokens (includes cache); output = completion_tokens (includes reasoning); total = total_tokens. Missing or invalid Usage makes the primary aggregate null. observedUsage sums only valid provider Usage, and is null if none was received.";

export function missingProviderUsage(): ProviderTokenUsage {
  return { input: null, inputUncached: null, cacheRead: null, cacheWrite: null, output: null, total: null, reasoning: null };
}

/** A stream can update Usage repeatedly; callers retain only its last event per request. */
export function aggregateProviderUsage(requests: readonly { readonly rawUsage?: unknown }[]): ProviderUsageAggregate {
  const observed: ProviderTokenUsage[] = [];
  const missingRequestNumbers: number[] = [];
  const diagnostics: string[] = [];
  requests.forEach((request, index) => {
    const parsed = parseUsage(request.rawUsage);
    if (parsed) observed.push(parsed);
    else {
      missingRequestNumbers.push(index + 1);
      diagnostics.push(`Request ${index + 1} has missing or invalid provider Usage.`);
    }
  });
  const observedUsage = sum(observed);
  const usageComplete = requests.length > 0 && missingRequestNumbers.length === 0;
  return {
    usage: usageComplete ? observedUsage : missingProviderUsage(),
    observedUsage,
    usageComplete,
    usageObservedRequests: observed.length,
    missingRequestNumbers,
    diagnostics,
  };
}

function parseUsage(value: unknown): ProviderTokenUsage | null {
  const raw = record(value);
  if (!raw) return null;
  const input = count(raw.prompt_tokens);
  const output = count(raw.completion_tokens);
  const total = count(raw.total_tokens);
  if (input === null || output === null || total === null || total !== input + output) return null;
  const promptDetails = record(raw.prompt_tokens_details);
  const completionDetails = record(raw.completion_tokens_details);
  const cacheRead = count(promptDetails?.cached_tokens ?? raw.prompt_cache_hit_tokens ?? raw.cached_tokens ?? 0);
  const cacheWrite = count(promptDetails?.cache_write_tokens ?? 0);
  if (cacheRead === null || cacheWrite === null || cacheRead + cacheWrite > input) return null;
  const reasoning = count(completionDetails?.reasoning_tokens);
  if (reasoning !== null && reasoning > output) return null;
  return { input, inputUncached: input - cacheRead - cacheWrite, cacheRead, cacheWrite, output, total, reasoning };
}

function sum(values: readonly ProviderTokenUsage[]): ProviderTokenUsage {
  if (values.length === 0) return missingProviderUsage();
  const at = (key: keyof ProviderTokenUsage): number | null => {
    const field = values.map((value) => value[key]);
    return field.every((value): value is number => value !== null) ? field.reduce((total, value) => total + value, 0) : null;
  };
  return { input: at("input"), inputUncached: at("inputUncached"), cacheRead: at("cacheRead"), cacheWrite: at("cacheWrite"), output: at("output"), total: at("total"), reasoning: at("reasoning") };
}

function count(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
