import { readFile } from "node:fs/promises";
import { isIP } from "node:net";

export interface AiConfig {
  enabled: boolean;
  baseUrl: string;
  model: string;
  apiKeyFile: string;
  /** undefined uses the environment's key file; empty string explicitly disables auth. */
  apiKey?: string;
  maxTokens: number;
  timeoutMs: number;
  contextChars: number;
}

function integer(value: string | undefined, fallback: number, min: number, max: number, recover = false): number {
  const n = value === undefined ? fallback : Number(value);
  if ((!Number.isInteger(n) || n < min || n > max) && recover) return fallback;
  if (!Number.isInteger(n) || n < min || n > max) throw new Error("Invalid Strata limit configuration. See docs/ai-assistant.md.");
  return n;
}

/** Literal local/private addresses avoid resolving arbitrary hostnames or following redirects. */
export function normalizeStrataUrl(value: string): string {
  let url: URL;
  try { url = new URL(value.trim()); } catch { throw new Error("Enter a valid local Strata API URL ending in /v1."); }
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const parts = host.split(".").map(Number);
  const localV4 = isIP(host) === 4 && (parts[0] === 127 || parts[0] === 10 ||
    (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) || (parts[0] === 192 && parts[1] === 168));
  const localV6 = isIP(host) === 6 && (host === "::1" || /^f[cd]/i.test(host));
  if (!["http:", "https:"].includes(url.protocol) || !(host === "localhost" || localV4 || localV6) ||
    url.pathname.replace(/\/$/, "") !== "/v1" || url.username || url.password || url.search || url.hash) {
    throw new Error("Use a localhost or private LAN IP address for Strata, ending in /v1. Cloud endpoints are not supported.");
  }
  // Resolve localhost to a literal loopback address rather than trusting DNS.
  if (url.hostname === "localhost") url.hostname = "127.0.0.1";
  return url.href.replace(/\/$/, "");
}

export function readAiConfig(env: NodeJS.ProcessEnv, recoverDefaults = false): AiConfig {
  let baseUrl: string;
  try { baseUrl = normalizeStrataUrl(env.DATAFORGE_STRATA_URL ?? env.PIAGENT_LLM_BASE_URL ?? "http://127.0.0.1:8080/v1"); }
  catch (error) { if (!recoverDefaults) throw error; baseUrl = "http://127.0.0.1:8080/v1"; }
  return {
    enabled: env.DATAFORGE_AI_ENABLED !== "false",
    baseUrl,
    model: (env.DATAFORGE_STRATA_MODEL ?? env.PIAGENT_LLM_MODEL ?? "").trim(),
    apiKeyFile: env.DATAFORGE_STRATA_API_KEY_FILE ?? env.PIAGENT_LLM_API_KEY_FILE ?? "",
    maxTokens: integer(env.DATAFORGE_AI_MAX_OUTPUT_TOKENS, 8000, 512, 16000, recoverDefaults),
    timeoutMs: integer(env.DATAFORGE_AI_TIMEOUT_MS, 600000, 10000, 900000, recoverDefaults),
    contextChars: integer(env.DATAFORGE_AI_CONTEXT_CHARS, 96000, 16000, 256000, recoverDefaults),
  };
}

export async function strataHeaders(config: AiConfig): Promise<Record<string, string>> {
  if (config.apiKey !== undefined) return config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {};
  if (!config.apiKeyFile) return {};
  let key: string;
  try { key = (await readFile(config.apiKeyFile, "utf8")).trim(); }
  catch { throw new Error("Cannot read the configured Strata API key file."); }
  if (!key || /[\r\n]/.test(key)) throw new Error("The Strata API key file must contain one nonempty key.");
  return { Authorization: `Bearer ${key}` };
}
