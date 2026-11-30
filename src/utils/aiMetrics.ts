/** Only allowlisted, numeric provider telemetry crosses the backend boundary. */
export interface AiCompletionMetrics {
  queueMs: number;
  elapsedMs: number;
  firstTokenMs?: number;
  promptTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  cachedTokens?: number;
  reasoningTokens?: number;
  promptMs?: number;
  decodeMs?: number;
  promptTokensPerSecond?: number;
  tokensPerSecond?: number;
  speedSource?: 'server' | 'observed';
}
export interface AiRoundMetrics extends Partial<AiCompletionMetrics> {
  round: number;
  contextChars: number;
  complete: boolean;
}
export interface AiRunMetrics {
  model?: string;
  contextWindowTokens?: number;
  contextBudgetChars: number;
  maxOutputTokens: number;
  elapsedMs: number;
  toolCalls: number;
  prunedHistoryMessages: number;
  rounds: AiRoundMetrics[];
}

export function metricNumber(value: unknown, integer = false): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER && (!integer || Number.isInteger(value)) ? value : undefined;
}

export function reportedTokenTotal(rounds: AiRoundMetrics[], field: 'promptTokens' | 'outputTokens' | 'cachedTokens'): { value?: number; reported: number } {
  const values = rounds.map(round => round[field]).filter((value): value is number => value !== undefined);
  return { value: values.length ? values.reduce((sum, value) => sum + value, 0) : undefined, reported: values.length };
}
