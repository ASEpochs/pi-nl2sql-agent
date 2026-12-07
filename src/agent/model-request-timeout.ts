import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { Model, ModelsSimpleStreamOptions, TranscriptContext } from "@earendil-works/pi-ai";

/**
 * AgentSession does not accept provider request options directly. Wrap its
 * ModelRuntime so every request gets both the provider timeout and an abort
 * signal that covers retries and an otherwise idle stream.
 */
export function withModelRequestTimeout(runtime: ModelRuntime, timeoutMs: number, maxRequests?: number): ModelRuntime {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    throw new Error("Model request timeout must be a positive integer.");
  }
  if (maxRequests !== undefined && (!Number.isSafeInteger(maxRequests) || maxRequests <= 0)) {
    throw new Error("Model request budget must be a positive integer.");
  }
  let requests = 0;

  return new Proxy(runtime, {
    get(target, property, receiver) {
      if (property === "streamSimple") {
        return (model: Model<any>, context: TranscriptContext, options?: ModelsSimpleStreamOptions) => {
          if (maxRequests !== undefined && requests >= maxRequests) {
            throw new Error(`Model request budget of ${maxRequests} was reached for this case.`);
          }
          requests += 1;
          const timeoutSignal = AbortSignal.timeout(timeoutMs);
          const signal = options?.signal
            ? AbortSignal.any([options.signal, timeoutSignal])
            : timeoutSignal;
          // No hidden SDK retries: every billable attempt must be observable.
          const transport = options?.fetch ?? globalThis.fetch;
          const observedFetch: typeof globalThis.fetch = async (...args) => {
            const response = await transport(...args);
            // Pi's OpenAI adapter invokes onResponse only after withResponse()
            // succeeds. Preserve real rejection statuses as well, without
            // logging headers, credentials, or consuming the response body.
            if (!response.ok) await options?.onResponse?.({ status: response.status, headers: {} }, model);
            return response;
          };
          return target.streamSimple(model, context, { ...options, timeoutMs, signal, maxRetries: 0, fetch: observedFetch });
        };
      }
      const value = Reflect.get(target, property, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
