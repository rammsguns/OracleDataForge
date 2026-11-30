import { reportedTokenTotal, type AiRunMetrics } from '../utils/aiMetrics';

const count = (value?: number) => value === undefined ? 'Not reported' : value.toLocaleString();
const duration = (value?: number) => value === undefined ? 'Not reported' : `${(value / 1000).toFixed(2)} s`;

export default function AiTelemetry({ metrics, active = false }: { metrics: AiRunMetrics; active?: boolean }) {
  const latest = metrics.rounds.at(-1);
  const prompt = reportedTokenTotal(metrics.rounds, 'promptTokens');
  const output = reportedTokenTotal(metrics.rounds, 'outputTokens');
  const cached = reportedTokenTotal(metrics.rounds, 'cachedTokens');
  const used = latest?.promptTokens === undefined || latest.outputTokens === undefined ? undefined : latest.promptTokens + latest.outputTokens;
  const percent = used === undefined || !metrics.contextWindowTokens ? undefined : used / metrics.contextWindowTokens * 100;
  const queueMs = metrics.rounds.length && metrics.rounds.every(round => round.queueMs !== undefined) ? metrics.rounds.reduce((sum, round) => sum + round.queueMs!, 0) : undefined;
  const speed = latest?.tokensPerSecond;
  return <details className="mt-3 border-t border-bdrsoft pt-2 text-[11px]" aria-label="Strata statistics">
    <summary className="cursor-pointer text-mute flex flex-wrap items-center gap-x-3 gap-y-1">
      <span>Strata details</span>
      <span>{speed === undefined ? 'Speed not reported' : `${latest?.speedSource === 'observed' ? '≈ ' : ''}${speed.toFixed(1)} tokens/s`}</span>
      <span>{output.value === undefined ? 'Output tokens not reported' : `${count(output.value)} output tokens`}</span>
      <span>{duration(metrics.elapsedMs)} elapsed</span>
      {percent !== undefined ? <span>{percent.toFixed(1)}% context</span> : latest && <span>{(latest.contextChars / metrics.contextBudgetChars * 100).toFixed(1)}% character budget</span>}
    </summary>
    <dl className="grid grid-cols-[minmax(0,1fr)_minmax(0,2fr)] gap-x-3 gap-y-1 mt-2 break-words">
      <dt className="text-mute">Model</dt><dd>{metrics.model || 'Checking…'}</dd>
      <dt className="text-mute">Latest round</dt><dd>{latest ? `${latest.round} · ${latest.complete ? 'complete' : active ? 'in progress' : 'interrupted'}` : active ? 'Waiting for Strata' : 'No inference started'}</dd>
      <dt className="text-mute">Generation speed</dt><dd>{speed === undefined ? 'Not reported' : `${speed.toFixed(1)} tokens/s · ${latest?.speedSource === 'server' ? 'Strata timing' : 'approximate, measured stream time'}`}</dd>
      <dt className="text-mute">Prompt processing</dt><dd>{latest?.promptTokensPerSecond === undefined ? 'Not reported' : `${latest.promptTokensPerSecond.toFixed(1)} tokens/s`}</dd>
      <dt className="text-mute">First token · latest round</dt><dd>{duration(latest?.firstTokenMs)}</dd>
      <dt className="text-mute">DataForge queue · all rounds</dt><dd>{duration(queueMs)}</dd>
      <dt className="text-mute">Inference · latest round</dt><dd>{duration(latest?.elapsedMs)}</dd>
      <dt className="text-mute">Prefill / decode · latest round</dt><dd>{duration(latest?.promptMs)} / {duration(latest?.decodeMs)}</dd>
      <dt className="text-mute">Prompt / output · latest round</dt><dd>{count(latest?.promptTokens)} / {count(latest?.outputTokens)} tokens</dd>
      <dt className="text-mute">Cached prompt · latest round</dt><dd>{count(latest?.cachedTokens)} tokens{latest?.cachedTokens !== undefined && !!latest.promptTokens ? ` · ${(latest.cachedTokens / latest.promptTokens * 100).toFixed(1)}% reused` : ''}</dd>
      {latest?.reasoningTokens !== undefined && <><dt className="text-mute">Reasoning · latest round</dt><dd>{count(latest.reasoningTokens)} tokens (included in output)</dd></>}
      <dt className="text-mute">Model context · latest round</dt><dd>{count(used)} / {count(metrics.contextWindowTokens)} tokens{percent !== undefined ? ` · ${percent.toFixed(1)}%` : ''}
        {percent !== undefined && <meter className="block w-full max-w-80 mt-1" aria-label="Model context usage" min={0} max={metrics.contextWindowTokens} value={used} />}</dd>
      <dt className="text-mute">Request character budget</dt><dd>{count(latest?.contextChars)} / {count(metrics.contextBudgetChars)} chars
        {latest && <meter className="block w-full max-w-80 mt-1" aria-label="Request character budget usage" min={0} max={metrics.contextBudgetChars} value={latest.contextChars} />}</dd>
      <dt className="text-mute">Maximum output · per round</dt><dd>{count(metrics.maxOutputTokens)} tokens</dd>
      <dt className="text-mute">Reported totals · all rounds</dt><dd>{count(prompt.value)} prompt / {count(output.value)} output / {count(cached.value)} cached tokens</dd>
      <dt className="text-mute">Usage coverage</dt><dd>{prompt.reported}/{metrics.rounds.length} rounds report prompt tokens; {output.reported}/{metrics.rounds.length} report output tokens; {cached.reported}/{metrics.rounds.length} report cache reuse</dd>
      <dt className="text-mute">Tool calls / trimmed history</dt><dd>{metrics.toolCalls} / {metrics.prunedHistoryMessages} messages</dd>
    </dl>
    <p className="text-mute mt-2">Context uses the latest round's prompt plus generated output. Repeated prompts count in totals; cached tokens are part of prompt tokens. Character budget is a separate DataForge limit. First token timing includes prefill and Strata's own queue, and may include reasoning or tool output. Statistics for interrupted rounds may be partial.</p>
  </details>;
}
