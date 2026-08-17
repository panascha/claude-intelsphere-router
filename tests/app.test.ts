import { describe, it, expect, vi, afterEach } from "vitest";
import { createApp } from "../src/app.js";
import { IntelSphereClient } from "../src/intelsphere.js";
import type { RouterConfig } from "../src/config.js";

function makeConfig(overrides: Partial<RouterConfig["intelsphere"]> = {}): RouterConfig {
  return {
    port: 3456,
    intelsphere: {
      apiKey: "test-key",
      endpoint: "https://example.invalid/chat",
      providers: ["Claude"],
      maxOutputTokens: 8192,
      timeoutMs: 5000,
      ...overrides,
    },
    anthropic: { enabled: false, baseUrl: "https://api.anthropic.com" },
    fakeStream: { chunkSizeChars: 80, chunkDelayMs: 0 },
  };
}

function app(config = makeConfig()) {
  return createApp(config, new IntelSphereClient(config));
}

function post(path: string, body: unknown, init: RequestInit = {}): Request {
  return new Request(`http://127.0.0.1${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    ...init,
  });
}

const message = {
  model: "claude-sonnet-4.5",
  max_tokens: 100,
  messages: [{ role: "user", content: "hi" }],
};

function stubGateway(status: number, body: string) {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(body, { status })));
}

const completion = JSON.stringify({
  id: "cmpl-1",
  choices: [{ message: { content: "hello" }, finish_reason: "stop" }],
  usage: { prompt_tokens: 3, completion_tokens: 1 },
});

afterEach(() => vi.unstubAllGlobals());

describe("POST /v1/messages", () => {
  it("returns an Anthropic message for a served request", async () => {
    stubGateway(200, completion);
    const res = await app().fetch(post("/v1/messages", message));
    const body = (await res.json()) as any;

    expect(res.status).toBe(200);
    expect(body.type).toBe("message");
    expect(body.content[0].text).toBe("hello");
  });

  it("re-emits the message as SSE when the client asked to stream", async () => {
    stubGateway(200, completion);
    const res = await app().fetch(post("/v1/messages", { ...message, stream: true }));
    const text = await res.text();

    expect(res.headers.get("Content-Type")).toBe("text/event-stream");
    expect(text).toContain("event: message_start");
    expect(text).toContain("event: message_stop");
  });

  it("answers quota exhaustion with a retryable 429 and a Retry-After", async () => {
    stubGateway(401, "you have reached daily limit");
    const res = await app().fetch(post("/v1/messages", message));

    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBe("30");
    expect((await res.json() as any).error.type).toBe("rate_limit_error");
  });

  it("answers a non-quota failure with a non-retryable 400", async () => {
    stubGateway(500, "gateway on fire");
    const res = await app().fetch(post("/v1/messages", message));

    expect(res.status).toBe(400);
    expect((await res.json() as any).error.type).toBe("invalid_request_error");
  });

  it("does not treat a misspelled provider name as a retryable failure", async () => {
    // A 429 here would loop the client forever against a config that can never work.
    stubGateway(200, completion);
    const res = await app(makeConfig({ providers: ["deepseek"] })).fetch(post("/v1/messages", message));

    expect(res.status).toBe(400);
    expect((await res.json() as any).error.message).toMatch(/no known provider/);
  });

  it("explains itself when no API key is configured", async () => {
    const res = await app(makeConfig({ apiKey: "" })).fetch(post("/v1/messages", message));

    expect(res.status).toBe(400);
    expect((await res.json() as any).error.message).toMatch(/no IntelSphere API key/);
  });

  it("rejects a non-JSON body without calling the gateway", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const res = await app().fetch(
      new Request("http://127.0.0.1/v1/messages", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{not json",
      })
    );

    expect(res.status).toBe(400);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("locally answered routes", () => {
  it("estimates count_tokens without touching the network", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const res = await app().fetch(post("/v1/messages/count_tokens", message));
    const body = (await res.json()) as any;

    expect(res.status).toBe(200);
    expect(body.input_tokens).toBeGreaterThan(0);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("lists the configured providers' models", async () => {
    const res = await app().fetch(new Request("http://127.0.0.1/v1/models"));
    const body = (await res.json()) as any;

    expect(body.data).toHaveLength(1);
    expect(body.data[0].id).toBe("claude-sonnet-4.5");
  });

  it("reports status", async () => {
    const res = await app().fetch(new Request("http://127.0.0.1/status"));
    const body = (await res.json()) as any;

    expect(body.intelsphere.configured).toBe(true);
    expect(body.requests).toEqual({ served: 0, failed: 0 });
  });

  it("refuses unknown routes with a readable error rather than proxying them", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const res = await app().fetch(new Request("http://127.0.0.1/v1/organizations/me"));

    expect(res.status).toBe(400);
    expect((await res.json() as any).error.message).toMatch(/not served by this router/);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
