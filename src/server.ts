import { installTimestampedConsole } from "./logTimestamps.js";
import { Hono } from "hono";
import { serve } from "@hono/node-server";
import { loadConfig } from "./config.js";
import { IntelSphereClient, IntelSphereError, estimateTokens } from "./intelsphere.js";
import { formatAnthropicToOpenAI } from "./translate/anthropicToOpenai.js";
import { formatOpenAIToAnthropic } from "./translate/openaiToAnthropic.js";
import { fakeStreamAnthropicMessage } from "./translate/fakeStream.js";
import dns from "node:dns";
import net from "node:net";

// First statement that runs: everything logged from here on carries a timestamp.
installTimestampedConsole();

// Node's Happy Eyeballs (autoSelectFamily) uses a short per-attempt connect
// timeout that mass-fails outbound fetches during concurrent bursts. Prefer
// IPv4 so connects get the normal OS timeout instead.
dns.setDefaultResultOrder("ipv4first");
net.setDefaultAutoSelectFamily(false);

const config = loadConfig();
const client = new IntelSphereClient(config);
const app = new Hono();

const startedAt = new Date().toISOString();
let served = 0;
let failed = 0;

function anthropicError(status: number, type: string, message: string): Response {
  return new Response(JSON.stringify({ type: "error", error: { type, message } }), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

// ---------------------------------------------------------------------------
// POST /v1/messages — the only route that reaches a model.
// ---------------------------------------------------------------------------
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

  const openaiRequest = formatAnthropicToOpenAI(anthropicBody);

  let result;
  try {
    result = await client.serve(openaiRequest, anthropicBody.model);
  } catch (err: any) {
    failed++;
    const message = err?.message ?? String(err);
    console.error(`[router] request failed: ${message}`);

    if (config.anthropic.enabled) {
      console.warn("[router] falling through to api.anthropic.com");
      return passthrough(c.req.raw, bodyText);
    }
    // 400 is deliberate: it is non-retryable, so Claude Code shows the message
    // instead of silently retry-looping against a dry key. The one exception is
    // pure quota exhaustion, where a later retry genuinely can succeed.
    return err instanceof IntelSphereError && err.exhausted
      ? anthropicError(429, "rate_limit_error", `[router] ${message}`)
      : anthropicError(400, "invalid_request_error", `[router] ${message}`);
  }

  served++;
  // Translate before reporting success: a malformed completion throws here.
  const anthropicMessage = formatOpenAIToAnthropic(result.completion, anthropicBody.model);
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

// ---------------------------------------------------------------------------
// The rest of the Anthropic surface Claude Code touches. These are answered
// locally on purpose: this router assumes you have an IntelSphere key and NOT
// an Anthropic one, so forwarding them upstream would only ever return 401.
// ---------------------------------------------------------------------------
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
  const openaiRequest = formatAnthropicToOpenAI(body);
  return c.json({ input_tokens: estimateTokens(openaiRequest) });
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

// Optional last resort — only reachable when you supplied Anthropic credentials.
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
  for (const h of ["content-encoding", "content-length", "transfer-encoding", "connection"]) out.delete(h);
  return new Response(upstream.body, { status: upstream.status, headers: out });
}

app.all("*", async (c) => {
  if (config.anthropic.enabled) return passthrough(c.req.raw);
  return anthropicError(
    400,
    "invalid_request_error",
    `[router] ${c.req.method} ${new URL(c.req.url).pathname} is not served by this router. ` +
      `It proxies /v1/messages to IntelSphere; enable anthropic.enabled in config.local.json to forward the rest.`
  );
});

// 127.0.0.1 only: the router holds your API key and performs no auth of its own,
// so binding wider would let anyone on the network spend your quota.
serve({ fetch: app.fetch, port: config.port, hostname: "127.0.0.1" }, (info) => {
  console.log(`claude-intelsphere-router listening on http://127.0.0.1:${info.port}`);
  if (!client.configured) {
    console.warn("[router] NO API KEY — set intelsphere.apiKey in config.local.json or INTELSPHERE_API_KEY");
  } else {
    console.log(`[router] provider order: ${client.providerOrder.join(" → ")}`);
  }
  console.log("Point Claude Code at it:");
  console.log(`  ANTHROPIC_BASE_URL=http://127.0.0.1:${info.port}`);
  console.log("  ANTHROPIC_AUTH_TOKEN=dummy");
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => process.exit(0));
}
