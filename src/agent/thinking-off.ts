/** Check the actual request, rather than trusting a UI label or model name. */
export function payloadHasThinkingOff(payload: unknown): boolean {
  if (!payload || typeof payload !== "object") return false;
  const value = payload as { thinking?: { type?: unknown }; enable_thinking?: unknown };
  return value.thinking?.type === "disabled" || value.enable_thinking === false;
}
