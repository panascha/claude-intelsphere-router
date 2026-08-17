// Every route the router answers. Kept apart from `server.ts` so the routes can
// be exercised by tests through `app.fetch(new Request(...))` without binding a
// port or loading a config file.

import { Hono } from "hono";
import type { RouterConfig } from "./config.js";
import { IntelSphereClient, IntelSphereError, estimateTokens } from "./intelsphere.js";
import { formatAnthropicToOpenAI } from "./translate/anthropicToOpenai.js";
import { formatOpenAIToAnthropic } from "./translate/openaiToAnthropic.js";
import { fakeStreamAnthropicMessage } from "./translate/fakeStream.js";

function anthropicError(
  status: number,
  type: string,
  message: string,
  extraHeaders: Record<string, string> = {}
): Response {
  return new Response(JSON.stringify({ type: "error", error: { type, message } }), {
    status,
    headers: { "Content-Type": "application/json", ...extraHeaders },
  });
}

export function createApp(config: RouterConfig, client: IntelSphereClient): Hono {
  const app = new Hono();
  const startedAt = new Date().toISOString();
  let served = 0;
  let failed = 0;

  // Optional last resort — only reachable when `anthropic.enabled` is on. The
  // router has no Anthropic credential of its own, so it forwards the client's:
  // with the README's `dummy` token this returns Anthropic's 401, and it is only
  // useful to someone who started Claude Code with a real one.
  async function passthrough(req: Request, bodyText?: string): Promise<Response> {
    const url = new URL(req.url);
    const target = config.anthropic.baseUrl + url.pathname + url.search;
    const headers = new Headers(req.headers);
    for (const h of ["host", "content-length", "connection", "accept-encoding"]) headers.delete(h);

    let upstream: Response;
    try {
      upstream = await fetch(target, {
        method: req.method,
        headers,
        body: req.method === "GET" || req.method === "HEAD" ? undefined : (bodyText ?? req.body),
        signal: req.signal,
        duplex: "half",
      } as RequestInit);
    } catch (err: any) {
      return anthropicError(502, "api_error", `[router] Anthropic unreachable: ${err?.message ?? err}`);
    }
    // undici decompresses the body but keeps the original encoding headers —
    // forwarding those corrupts the client.
    const out = new Headers(upstream.headers);
    for (const h of ["content-encoding", "content-length", "transfer-encoding", "connection"]) {
      out.delete(h);
    }
    return new Response(upstream.body, { status: upstream.status, headers: out });
  }

  // -------------------------------------------------------------------------
  // POST /v1/messages — the only route that reaches a model.
  // -------------------------------------------------------------------------
  app.post("/v1/messages", async (c) => {
    const bodyText = await c.req.text();

    let anthropicBody: any;
    try {
      anthropicBody = JSON.parse(bodyText);
    } catch {
      return anthropicError(400, "invalid_request_error", "[router] request body is not valid JSON");
    }

    if (!client.configured) {
      return anthropicError(
        400,
        "invalid_request_error",
        "[router] no IntelSphere API key. Put it in config.local.json (intelsphere.apiKey) or set INTELSPHERE_API_KEY."
      );
    }

    let openaiRequest: any;
    try {
      openaiRequest = formatAnthropicToOpenAI(anthropicBody);
    } catch (err: any) {
      return anthropicError(
        400,
        "invalid_request_error",
        `[router] could not translate the request: ${err?.message ?? err}`
      );
    }

    let result;
    try {
      result = await client.serve(openaiRequest, anthropicBody.model, c.req.raw.signal);
    } catch (err: any) {
      failed++;
      const message = err?.message ?? String(err);

      if (c.req.raw.signal.aborted) {
        console.log("[router] client closed the request");
        return anthropicError(499, "invalid_request_error", "[router] client closed request");
      }
      console.error(`[router] request failed: ${message}`);

      if (config.anthropic.enabled) {
        console.warn("[router] falling through to api.anthropic.com");
        return passthrough(c.req.raw, bodyText);
      }
      // 400 is deliberate: it is non-retryable, so Claude Code shows the message
      // instead of silently retry-looping against a dry key. The one exception is
      // pure quota exhaustion, where a later retry genuinely can succeed — the
      // walk may reach a provider whose quota flag has since expired.
      return err instanceof IntelSphereError && err.exhausted
        ? anthropicError(429, "rate_limit_error", `[router] ${message}`, { "Retry-After": "30" })
        : anthropicError(400, "invalid_request_error", `[router] ${message}`);
    }

    let anthropicMessage: any;
    try {
      // Translate before reporting success: a malformed completion throws here.
      anthropicMessage = formatOpenAIToAnthropic(result.completion, anthropicBody.model);
    } catch (err: any) {
      failed++;
      console.error(`[router] ${result.provider} returned an untranslatable completion: ${err?.message}`);
      return anthropicError(
        400,
        "invalid_request_error",
        `[router] ${result.provider} returned a malformed completion: ${err?.message ?? err}`
      );
    }

    served++;
    const usage = result.completion?.usage ?? {};
    console.log(
      `[router] ${result.provider} (${result.model}) ` +
        `in=${usage.prompt_tokens ?? "?"} out=${usage.completion_tokens ?? "?"} ${result.latencyMs}ms`
    );

    if (anthropicBody.stream) {
      // The gateway is non-streaming, so the finished message is re-emitted as
      // Anthropic SSE — Claude Code always asks for a stream.
      return new Response(fakeStreamAnthropicMessage(anthropicMessage, config.fakeStream), {
        status: 200,
        headers: {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        },
      });
    }
    return new Response(JSON.stringify(anthropicMessage), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  });

  // -------------------------------------------------------------------------
  // The rest of the Anthropic surface Claude Code touches. These are answered
  // locally on purpose: this router assumes you have an IntelSphere key and NOT
  // an Anthropic one, so forwarding them upstream would only ever return 401.
  // -------------------------------------------------------------------------
  app.post("/v1/messages/count_tokens", async (c) => {
    let body: any;
    try {
      body = await c.req.json();
    } catch {
      return anthropicError(400, "invalid_request_error", "[router] request body is not valid JSON");
    }
    // chars/4, the same estimate used for the context-fit check. The gateway
    // exposes no token counter, and Claude Code only uses this figure to decide
    // when to compact.
    return c.json({ input_tokens: estimateTokens(formatAnthropicToOpenAI(body)) });
  });

  app.get("/v1/models", (c) =>
    c.json({
      data: client.models().map(({ id, provider }) => ({
        id,
        type: "model",
        display_name: `${provider} (${id})`,
        created_at: startedAt,
      })),
      has_more: false,
    })
  );

  app.get("/status", (c) =>
    c.json({
      router: "claude-intelsphere-router",
      startedAt,
      intelsphere: client.status(),
      anthropicFallback: config.anthropic.enabled,
      requests: { served, failed },
    })
  );

  app.post("/reset-quota", (c) => {
    client.resetExhausted();
    return c.json({ ok: true, message: "per-provider quota flags cleared" });
  });

  app.all("*", async (c) => {
    if (config.anthropic.enabled) return passthrough(c.req.raw);
    return anthropicError(
      400,
      "invalid_request_error",
      `[router] ${c.req.method} ${new URL(c.req.url).pathname} is not served by this router. ` +
        `It proxies /v1/messages to IntelSphere; enable anthropic.enabled in config.local.json to forward the rest.`
    );
  });

  return app;
}
