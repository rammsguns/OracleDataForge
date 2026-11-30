import type { AiConfig } from "./config.ts";
import { strataHeaders } from "./config.ts";
import { metricNumber, type AiCompletionMetrics } from '../../src/utils/aiMetrics.ts';

export interface ToolCall { id: string; type: "function"; function: { name: string; arguments: string } }
export interface Message { role: "system" | "user" | "assistant" | "tool"; content: string | null; tool_calls?: ToolCall[]; tool_call_id?: string }
export interface ToolDefinition { type: "function"; function: { name: string; description: string; parameters: Record<string, unknown> } }
export interface Completion { message: Message; limited: boolean; metrics: AiCompletionMetrics }

/** One queue shared by status checks and all conversations on this backend. */
export class StrataQueue {
  private active = false;
  private waiting: { start: () => void; cancel: () => void }[] = [];
  async run<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
    signal.throwIfAborted();
    if (this.waiting.length >= 8) throw new Error("Strata is busy. Try again after another request finishes.");
    await new Promise<void>((resolve, reject) => {
      const entry = {
        start: () => { signal.removeEventListener("abort", entry.cancel); this.active = true; resolve(); },
        cancel: () => { this.waiting = this.waiting.filter(item => item !== entry); reject(signal.reason); },
      };
      if (!this.active) entry.start();
      else { this.waiting.push(entry); signal.addEventListener("abort", entry.cancel, { once: true }); }
    });
    try { signal.throwIfAborted(); return await work(); }
    finally { this.active = false; this.waiting.shift()?.start(); }
  }
}
const queue = new StrataQueue();

async function boundedJson(response: Response): Promise<unknown> {
  const body = await boundedText(response, 1048576);
  try { return JSON.parse(body); } catch { throw new Error("Strata returned invalid JSON."); }
}
async function boundedText(response: Response, max: number): Promise<string> {
  if (!response.body) throw new Error("Strata returned an empty response.");
  const reader = response.body.getReader(); let size = 0; let text = ""; const decoder = new TextDecoder();
  try {
    while (true) {
      const part = await reader.read(); if (part.done) break;
      size += part.value.byteLength;
      if (size > max) throw new Error("Strata response exceeded the response limit.");
      text += decoder.decode(part.value, { stream: true });
    }
    return text + decoder.decode();
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}

export class StrataClient {
  private readonly contextWindows = new Map<string, number>();
  constructor(readonly config: AiConfig, private readonly transport: typeof fetch = fetch) {}

  contextWindow(model: string): number | undefined { return this.contextWindows.get(model); }

  private async request(path: string, signal: AbortSignal, init: RequestInit = {}): Promise<Response> {
    const response = await this.transport(`${this.config.baseUrl}${path}`, {
      ...init, signal, redirect: "error", headers: { ...await strataHeaders(this.config), ...init.headers },
    });
    if (!response.ok) { await response.body?.cancel(); throw new Error(`Strata returned HTTP ${response.status}. Check its loaded model and local authentication.`); }
    return response;
  }

  async listModels(signal: AbortSignal): Promise<string[]> {
    return queue.run(signal, async () => {
      const healthResponse = await this.transport(new URL("/health", this.config.baseUrl), {
        signal, redirect: "error", headers: await strataHeaders(this.config),
      });
      if (!healthResponse.ok) { await healthResponse.body?.cancel(); throw new Error("Local Strata health check failed."); }
      const health = await boundedJson(healthResponse) as { status?: string; loaded?: boolean; model_loaded?: boolean; max_context?: number; model?: string };
      if (!health || health.loaded === false || health.model_loaded === false || !["ok", "healthy", "loaded"].includes(health.status ?? "")) {
        throw new Error("Strata is unloaded or not ready. Load the model in Strata and refresh status.");
      }
      const models = await boundedJson(await this.request("/models", signal)) as { data?: { id: string; meta?: { n_ctx?: number }; max_model_len?: number; context_length?: number; max_context_length?: number }[] } | null;
      const entries = Array.isArray(models?.data) ? models.data.filter(model => model && typeof model === 'object' && typeof model.id === 'string' && model.id.length > 0) : [];
      const ids = entries.map(model => model.id);
      this.contextWindows.clear();
      for (const model of entries) {
        const context = [model.meta?.n_ctx, model.max_model_len, model.context_length, model.max_context_length,
          ...(ids.length === 1 || health.model === model.id ? [health.max_context] : [])]
          .map(value => metricNumber(value, true)).find(value => value !== undefined && value > 0);
        if (context !== undefined) this.contextWindows.set(model.id, context);
      }
      return [...new Set(ids)];
    });
  }

  async ready(signal: AbortSignal): Promise<string> {
    const ids = await this.listModels(signal);
    if (this.config.model) {
      if (!ids.includes(this.config.model)) throw new Error("The configured model is not loaded in local Strata.");
      return this.config.model;
    }
    if (ids.length !== 1) throw new Error("Select the loaded model in AI Settings.");
    return ids[0];
  }

  async complete(model: string, messages: Message[], tools: ToolDefinition[], signal: AbortSignal, delta: (text: string) => void, onMetrics?: (metrics: AiCompletionMetrics) => void): Promise<Completion> {
    const queuedAt = performance.now();
    return queue.run(signal, async () => {
      const startedAt = performance.now();
      let firstTokenAt: number | undefined, lastTokenAt: number | undefined, generationEvents = 0, lastPublished = 0;
      const metrics: AiCompletionMetrics = { queueMs: startedAt - queuedAt, elapsedMs: 0 };
      const publish = (force = false) => {
        const now = performance.now(); metrics.elapsedMs = now - startedAt;
        if (firstTokenAt !== undefined) metrics.firstTokenMs = firstTokenAt - startedAt;
        // A buffered single chunk cannot establish a meaningful stream generation rate.
        if (metrics.speedSource !== 'server' && metrics.outputTokens !== undefined && metrics.outputTokens > 1 && generationEvents > 1 && firstTokenAt !== undefined && lastTokenAt !== undefined && lastTokenAt - firstTokenAt >= 250) {
          metrics.tokensPerSecond = (metrics.outputTokens - 1) / ((lastTokenAt - firstTokenAt) / 1000); metrics.speedSource = 'observed';
        }
        if (force || now - lastPublished >= 250) { lastPublished = now; onMetrics?.({ ...metrics }); }
      };
      publish(true);
      try {
        const response = await this.request("/chat/completions", signal, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ model, messages, stream: true, stream_options: { include_usage: true }, temperature: 0.15, max_tokens: this.config.maxTokens,
            reasoning_effort: "low", ...(tools.length ? { tools, tool_choice: "auto", parallel_tool_calls: false } : {}) }),
        });
        if (!response.body) throw new Error("Strata returned no response stream.");
        const reader = response.body.getReader(); const decoder = new TextDecoder();
        let pending = "", text = "", bytes = 0, finished = false, limited = false;
        const calls = new Map<number, ToolCall>();
        const consume = (block: string) => {
          const data = block.split(/\r?\n/).filter(line => line.startsWith("data:")).map(line => line.slice(5).trimStart()).join("\n");
          if (!data) return;
          if (data === "[DONE]") { finished = true; return; }
          const payload = JSON.parse(data);
          if (payload.error) throw new Error("Strata could not complete this request.");
          // Usage can arrive after finish_reason, in an event with no choices.
          const assign = (field: keyof AiCompletionMetrics, value: unknown, integer = false) => {
            const number = metricNumber(value, integer);
            if (number !== undefined) Object.assign(metrics, { [field]: number });
          };
          assign('promptTokens', payload.usage?.prompt_tokens, true);
          assign('outputTokens', payload.usage?.completion_tokens, true);
          assign('totalTokens', payload.usage?.total_tokens, true);
          assign('cachedTokens', payload.usage?.prompt_tokens_details?.cached_tokens, true);
          assign('reasoningTokens', payload.usage?.completion_tokens_details?.reasoning_tokens, true);
          assign('promptMs', payload.timings?.prompt_ms);
          assign('decodeMs', payload.timings?.predicted_ms);
          assign('promptTokensPerSecond', payload.timings?.prompt_per_second);
          const speed = metricNumber(payload.timings?.predicted_per_second);
          if (speed !== undefined) { metrics.tokensPerSecond = speed; metrics.speedSource = 'server'; }
          else if (metrics.speedSource !== 'server' && metrics.outputTokens !== undefined && metrics.decodeMs && metrics.decodeMs > 0) {
            metrics.tokensPerSecond = metrics.outputTokens / (metrics.decodeMs / 1000); metrics.speedSource = 'server';
          }
          if (payload.usage && metricNumber(payload.usage.total_tokens, true) === undefined && metrics.promptTokens !== undefined && metrics.outputTokens !== undefined) metrics.totalTokens = metrics.promptTokens + metrics.outputTokens;
          publish();
          const choice = payload.choices?.[0]; if (!choice) return;
          if (choice.finish_reason) { finished = true; limited = choice.finish_reason === "length"; }
          const chunk = choice.delta;
          if (chunk?.content || chunk?.reasoning_content || chunk?.reasoning || chunk?.tool_calls?.length) {
            lastTokenAt = performance.now(); firstTokenAt ??= lastTokenAt; generationEvents++;
          }
          if (typeof chunk?.content === "string") { text += chunk.content; delta(chunk.content); }
          for (const part of chunk?.tool_calls ?? []) {
            if (!Number.isInteger(part.index) || part.index < 0 || part.index > 15) throw new Error("Invalid Strata tool response.");
            const call = calls.get(part.index) ?? { id: "", type: "function" as const, function: { name: "", arguments: "" } };
            if (part.id) call.id = part.id;
            if (typeof part.function?.name === "string") call.function.name += part.function.name;
            if (typeof part.function?.arguments === "string") call.function.arguments += part.function.arguments;
            calls.set(part.index, call);
          }
        };
        try {
          while (true) {
            const { done, value } = await reader.read(); if (done) break;
            bytes += value.byteLength;
            if (bytes > 2 * 1024 * 1024) throw new Error("Strata response exceeded the response limit.");
            pending += decoder.decode(value, { stream: true });
            let boundary: RegExpExecArray | null;
            while ((boundary = /\r?\n\r?\n/.exec(pending))) {
              consume(pending.slice(0, boundary.index)); pending = pending.slice(boundary.index + boundary[0].length);
            }
          }
          pending += decoder.decode(); if (pending.trim()) consume(pending);
          if (!finished) throw new Error("Strata stream ended before completion. The displayed answer is incomplete.");
          if ([...calls.values()].some(call => !call.id || !call.function.name)) throw new Error("Strata returned an incomplete tool call.");
          if (!text.trim() && !calls.size) throw new Error("Strata returned no answer. Try a narrower question.");
          publish(true);
          return { message: { role: "assistant", content: text || null, ...(calls.size ? { tool_calls: [...calls.values()] } : {}) }, limited, metrics: { ...metrics } };
        } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
      } finally { publish(true); }
    });
  }
}
