// Everything that talks to the IntelSphere gateway.
//
// One API key, many providers: the gateway meters each provider separately, so
// a key that is out of Claude quota can still serve Deepseek. That is why this
// file walks an ordered provider list inside a single request instead of just
// posting once — the walk is the whole point of the router.

import type { RouterConfig } from "./config.js";

/** Provider -> the model id to send for it. */
export const PROVIDER_MODEL_MAP: Record<string, string> = {
  Claude: "claude-sonnet-4.5",
  Deepseek: "deepseek-v4-pro",
  Gemini: "gemini-3.6-flash",
  Qwen: "qwen3.7-plus",
  OpenAI: "gpt-5-mini",
  xAI: "grok-4.3",
  Nova: "nova-pro-v1",
  MiniMax: "minimax-m3",
  MoonshotAI: "kimi-k3",
  Meta: "llama-4-maverick",
  Mistral: "mistral-medium-3",
};

/**
 * Default try-order. Claude first because Claude Code's prompts are written for
 * it; the rest descend by how well they hold up on tool-heavy agent turns.
 */
export const DEFAULT_PROVIDER_ORDER = [
  "Claude", "Deepseek", "Qwen", "Gemini", "OpenAI",
  "xAI", "MoonshotAI", "MiniMax", "Meta", "Mistral", "Nova",
];

/** Claude model ids the gateway accepts — a request asking for one of these keeps it. */
const CLAUDE_MODELS = [
  "claude-sonnet-5", "claude-sonnet-4.6", "claude-sonnet-4.5",
  "claude-haiku-4.5", "claude-sonnet-4", "claude-3.7-sonnet",
];

/** Conservative context windows, used to skip providers that cannot hold the request. */
const PROVIDER_CONTEXT: Record<string, number> = {
  Claude: 200_000, Deepseek: 128_000, Gemini: 1_000_000, Nova: 200_000, xAI: 256_000,
  Qwen: 131_072, OpenAI: 128_000, MiniMax: 128_000, MoonshotAI: 128_000,
  Meta: 128_000, Mistral: 128_000,
};
const DEFAULT_CONTEXT = 128_000;

export interface ServeResult {
  /** e.g. `intelsphere:Deepseek` — logged and returned in `/status`. */
  provider: string;
  model: string;
  /** Raw OpenAI chat-completion body. */
  completion: any;
  latencyMs: number;
}

/** Every failure this module raises. `exhausted` = the key is out of quota everywhere. */
export class IntelSphereError extends Error {
  constructor(message: string, readonly exhausted = false) {
    super(message);
    this.name = "IntelSphereError";
  }
}

/** Which model to send for a provider, honouring an explicitly requested Claude model. */
export function pickModel(provider: string, requestedModel?: string): string | undefined {
  if (provider === "Claude" && requestedModel) {
    if (CLAUDE_MODELS.includes(requestedModel)) return requestedModel;
    // Claude Code runs its background chores (conversation titles, summaries)
    // against a haiku-class model and only its main turns against sonnet. Those
    // ids are dated (`claude-haiku-4-5-20251001`) so they never match the list
    // above — without this, every cheap chore spends the sonnet quota, which is
    // the first provider tried and the one worth conserving.
    if (/haiku/i.test(requestedModel)) return "claude-haiku-4.5";
  }
  return PROVIDER_MODEL_MAP[provider];
}

/** chars/4 — the same rough estimate used to decide context fit and answer count_tokens. */
export function estimateTokens(openaiRequest: any): number {
  return (
    Math.ceil(JSON.stringify(openaiRequest?.messages ?? []).length / 4) +
    Math.ceil(JSON.stringify(openaiRequest?.tools ?? []).length / 4)
  );
}

export function fitsContext(provider: string, estTokens: number, maxOutputTokens: number): boolean {
  return estTokens + maxOutputTokens <= (PROVIDER_CONTEXT[provider] ?? DEFAULT_CONTEXT) * 0.95;
}

/** Outbound payload: our model, clamped output, never streaming (the gateway blocks). */
export function buildPayload(openaiRequest: any, model: string, maxOutputTokens: number): any {
  const payload = { ...openaiRequest, model };
  delete payload.stream;
  if (!payload.max_tokens || payload.max_tokens > maxOutputTokens) {
    payload.max_tokens = maxOutputTokens;
  }
  return payload;
}

/** Node surfaces fetch timeouts as TimeoutError/AbortError, sometimes only on `cause`. */
function isAbortError(err: any): boolean {
  const names = [err?.name, err?.cause?.name];
  return names.includes("TimeoutError") || names.includes("AbortError");
}

/**
 * How long a provider stays benched after it reports "out of quota". The
 * gateway resets quota daily, but this router is meant to stay running for
 * days: a permanent flag would leave every provider benched forever after one
 * dry afternoon. Expiring costs one wasted probe per provider per half hour and
 * makes the router heal itself across the daily reset.
 */
const EXHAUSTED_TTL_MS = 30 * 60_000;

export class IntelSphereClient {
  /** Last `daily_remaining_tokens` the gateway reported, per provider. Free telemetry for /status. */
  private remaining = new Map<string, { tokens: number; at: number }>();
  /** Provider -> when its "out of quota" verdict stops applying. */
  private exhausted = new Map<string, number>();

  constructor(private config: RouterConfig) {}

  /** True while this provider's last "out of quota" verdict is still fresh. */
  private isExhausted(provider: string): boolean {
    const until = this.exhausted.get(provider);
    if (until === undefined) return false;
    if (Date.now() >= until) {
      this.exhausted.delete(provider);
      return false;
    }
    return true;
  }

  get configured(): boolean {
    return Boolean(this.config.intelsphere.apiKey);
  }

  get providerOrder(): string[] {
    const configured = this.config.intelsphere.providers;
    const order = configured.length ? configured : DEFAULT_PROVIDER_ORDER;
    // Drop anything with no model mapping rather than failing mid-walk on it.
    return order.filter((p) => PROVIDER_MODEL_MAP[p]);
  }

  /** Configured names this router has no model for — a typo check for startup. */
  get unknownProviders(): string[] {
    return this.config.intelsphere.providers.filter((p) => !PROVIDER_MODEL_MAP[p]);
  }

  status(): Record<string, unknown> {
    return {
      configured: this.configured,
      providers: this.providerOrder.map((provider) => ({
        provider,
        model: PROVIDER_MODEL_MAP[provider],
        exhausted: this.isExhausted(provider),
        remainingTokens: this.remaining.get(provider)?.tokens ?? null,
        observedAt: this.remaining.get(provider)
          ? new Date(this.remaining.get(provider)!.at).toISOString()
          : null,
      })),
    };
  }

  /** Models to advertise on `GET /v1/models`. */
  models(): { id: string; provider: string }[] {
    return this.providerOrder.map((provider) => ({ id: PROVIDER_MODEL_MAP[provider]!, provider }));
  }

  /**
   * Serve one request, walking the provider list until one answers. Throws
   * `IntelSphereError` when every provider was tried — `exhausted` is true only
   * when the reason was quota rather than a bad request or an outage.
   */
  async serve(
    openaiRequest: any,
    requestedModel?: string,
    clientSignal?: AbortSignal
  ): Promise<ServeResult> {
    const { apiKey, endpoint, maxOutputTokens, timeoutMs } = this.config.intelsphere;
    if (!apiKey) throw new IntelSphereError("no IntelSphere API key configured");

    const order = this.providerOrder;
    if (!order.length) {
      // Never retryable, and worth its own message: the usual cause is a typo in
      // `intelsphere.providers` (the names are case-sensitive), and reporting
      // that as quota exhaustion would send the client into a retry loop against
      // a list that can never serve anything.
      const configured = this.config.intelsphere.providers;
      throw new IntelSphereError(
        configured.length
          ? `no known provider in intelsphere.providers (${configured.join(", ")}). ` +
            `Known providers: ${Object.keys(PROVIDER_MODEL_MAP).join(", ")}`
          : "no providers available"
      );
    }

    // Whole-request budget, not just a per-call one: a walk of eleven providers
    // each failing slowly would otherwise stack unbounded latency onto one turn.
    const deadline = Date.now() + timeoutMs;
    const estTokens = estimateTokens(openaiRequest);
    const failures: string[] = [];
    let quotaOnly = true;

    for (const provider of order) {
      if (this.isExhausted(provider)) {
        failures.push(`${provider}: out of quota`);
        continue;
      }
      if (!fitsContext(provider, estTokens, maxOutputTokens)) {
        // Not a quota problem: retrying an oversized request changes nothing,
        // so it must not come back as a retryable 429.
        quotaOnly = false;
        failures.push(`${provider}: context too small for ~${estTokens} tokens`);
        continue;
      }
      const budgetLeft = deadline - Date.now();
      if (budgetLeft <= 0) {
        quotaOnly = false;
        failures.push(`time budget of ${timeoutMs}ms exhausted before ${provider}`);
        break;
      }
      const model = pickModel(provider, requestedModel)!;

      const started = Date.now();
      let res: Response;
      let text: string;
      try {
        res = await fetch(endpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
          body: JSON.stringify(buildPayload(openaiRequest, model, maxOutputTokens)),
          // The client's own signal is folded in so that pressing Esc in Claude
          // Code actually stops the gateway call instead of leaving it to finish
          // and bill the quota for an answer nobody will read.
          signal: clientSignal
            ? AbortSignal.any([AbortSignal.timeout(budgetLeft), clientSignal])
            : AbortSignal.timeout(budgetLeft),
        });
        text = await res.text();
      } catch (err: any) {
        quotaOnly = false;
        if (clientSignal?.aborted) throw new IntelSphereError("client closed the request");
        if (isAbortError(err)) {
          // At our abort the gateway is probably still generating and still
          // spending this key's quota. Retrying on another provider would pay
          // for the same turn twice, so give up on the whole request.
          throw new IntelSphereError(`${provider} timed out after ${budgetLeft}ms`);
        }
        // Every provider sits behind the same host, so a transport failure is
        // the gateway being unreachable, not this provider being broken.
        throw new IntelSphereError(`gateway unreachable at ${provider}: ${err?.message ?? err}`);
      }

      if (res.status === 200) {
        let body: any;
        try {
          body = JSON.parse(text);
        } catch {
          quotaOnly = false;
          failures.push(`${provider}: HTTP 200 with non-JSON body`);
          continue;
        }
        // IntelSphere wraps upstream provider errors in an HTTP 200 that has no
        // `choices`. Treat that as a failure and walk on — never as success.
        if (!body?.choices?.length) {
          quotaOnly = false;
          failures.push(`${provider}: HTTP 200 without choices: ${text.slice(0, 120)}`);
          continue;
        }
        const remainingTokens = body?.model_quota?.daily_remaining_tokens;
        if (typeof remainingTokens === "number") {
          this.remaining.set(provider, { tokens: remainingTokens, at: Date.now() });
        }
        return {
          provider: `intelsphere:${provider}`,
          model,
          completion: body,
          latencyMs: Date.now() - started,
        };
      }

      if (res.status === 401 && text.includes("reached daily limit")) {
        this.exhausted.set(provider, Date.now() + EXHAUSTED_TTL_MS);
        failures.push(`${provider}: out of quota`);
        continue;
      }

      quotaOnly = false;
      failures.push(`${provider}: HTTP ${res.status}: ${text.slice(0, 120)}`);
      if (res.status === 401 || res.status === 403) {
        // A key problem, not a provider problem — no other provider will fare better.
        throw new IntelSphereError(`IntelSphere rejected the API key (HTTP ${res.status}): ${text.slice(0, 200)}`);
      }
    }

    throw new IntelSphereError(`no provider served the request — ${failures.join("; ")}`, quotaOnly);
  }

  /** Clear the per-provider quota flags (the gateway resets them daily). */
  resetExhausted(): void {
    this.exhausted.clear();
  }
}
