import { describe, it, expect, vi, afterEach } from "vitest";
import {
  IntelSphereClient,
  IntelSphereError,
  buildPayload,
  estimateTokens,
  fitsContext,
  pickModel,
} from "../src/intelsphere.js";
import type { RouterConfig } from "../src/config.js";

function makeConfig(providers: string[]): RouterConfig {
  return {
    port: 3456,
    intelsphere: {
      apiKey: "test-key",
      endpoint: "https://example.invalid/chat",
      providers,
      maxOutputTokens: 8192,
      timeoutMs: 1000,
    },
    anthropic: { enabled: false, baseUrl: "https://api.anthropic.com" },
    fakeStream: { chunkSizeChars: 80, chunkDelayMs: 0 },
  };
}

/** Queue one canned Response per call, in order. */
function stubFetch(responses: { status: number; body: string }[]) {
  const calls: any[] = [];
  const fn = vi.fn(async (_url: string, init: any) => {
    calls.push(JSON.parse(init.body));
    const next = responses.shift();
    if (!next) throw new Error("unexpected extra fetch");
    return new Response(next.body, { status: next.status });
  });
  vi.stubGlobal("fetch", fn);
  return calls;
}

const ok = (text: string) =>
  JSON.stringify({ choices: [{ message: { content: text }, finish_reason: "stop" }] });

afterEach(() => vi.unstubAllGlobals());

describe("pickModel", () => {
  it("keeps an explicitly requested Claude model", () => {
    expect(pickModel("Claude", "claude-haiku-4.5")).toBe("claude-haiku-4.5");
  });

  it("falls back to the provider's default model", () => {
    expect(pickModel("Claude", "gpt-4")).toBe("claude-sonnet-4.5");
    expect(pickModel("Deepseek", "claude-haiku-4.5")).toBe("deepseek-v4-pro");
  });

  it("returns undefined for an unknown provider", () => {
    expect(pickModel("Nonesuch")).toBeUndefined();
  });
});

describe("buildPayload", () => {
  it("clamps max_tokens and strips stream", () => {
    const payload = buildPayload({ messages: [], max_tokens: 32000, stream: true }, "m", 8192);
    expect(payload.max_tokens).toBe(8192);
    expect(payload.stream).toBeUndefined();
    expect(payload.model).toBe("m");
  });

  it("fills in max_tokens when the request omits it", () => {
    expect(buildPayload({ messages: [] }, "m", 8192).max_tokens).toBe(8192);
  });
});

describe("fitsContext", () => {
  it("rejects a request larger than the provider's window", () => {
    expect(fitsContext("Deepseek", 5_000, 8192)).toBe(true);
    expect(fitsContext("Deepseek", 200_000, 8192)).toBe(false);
    expect(fitsContext("Gemini", 200_000, 8192)).toBe(true);
  });
});

describe("estimateTokens", () => {
  it("counts messages and tools at chars/4", () => {
    expect(estimateTokens({ messages: [], tools: [] })).toBeGreaterThan(0);
    const small = estimateTokens({ messages: [{ role: "user", content: "hi" }] });
    const big = estimateTokens({ messages: [{ role: "user", content: "hi".repeat(400) }] });
    expect(big).toBeGreaterThan(small);
  });
});

describe("IntelSphereClient.serve", () => {
  it("serves from the first provider that answers", async () => {
    const calls = stubFetch([{ status: 200, body: ok("hello") }]);
    const result = await new IntelSphereClient(makeConfig(["Claude", "Deepseek"])).serve({ messages: [] });

    expect(result.provider).toBe("intelsphere:Claude");
    expect(result.model).toBe("claude-sonnet-4.5");
    expect(calls).toHaveLength(1);
  });

  it("walks to the next provider on an HTTP 200 without choices", async () => {
    stubFetch([
      { status: 200, body: JSON.stringify({ error: "upstream blew up" }) },
      { status: 200, body: ok("hello") },
    ]);
    const result = await new IntelSphereClient(makeConfig(["Claude", "Deepseek"])).serve({ messages: [] });

    expect(result.provider).toBe("intelsphere:Deepseek");
  });

  it("marks a provider exhausted on a daily-limit 401 and keeps walking", async () => {
    stubFetch([
      { status: 401, body: "you have reached daily limit" },
      { status: 200, body: ok("hello") },
    ]);
    const client = new IntelSphereClient(makeConfig(["Claude", "Deepseek"]));
    const result = await client.serve({ messages: [] });

    expect(result.provider).toBe("intelsphere:Deepseek");
    const status = client.status() as any;
    expect(status.providers.find((p: any) => p.provider === "Claude").exhausted).toBe(true);
  });

  it("skips a provider already known to be exhausted", async () => {
    stubFetch([
      { status: 401, body: "you have reached daily limit" },
      { status: 200, body: ok("first") },
      { status: 200, body: ok("second") },
    ]);
    const client = new IntelSphereClient(makeConfig(["Claude", "Deepseek"]));
    await client.serve({ messages: [] });
    const second = await client.serve({ messages: [] });

    // Claude is skipped without a call, so the second turn's single fetch is Deepseek's.
    expect(second.provider).toBe("intelsphere:Deepseek");
  });

  it("flags quota exhaustion as retryable, other failures as not", async () => {
    stubFetch([
      { status: 401, body: "you have reached daily limit" },
      { status: 401, body: "you have reached daily limit" },
    ]);
    await expect(
      new IntelSphereClient(makeConfig(["Claude", "Deepseek"])).serve({ messages: [] })
    ).rejects.toMatchObject({ name: "IntelSphereError", exhausted: true });

    stubFetch([{ status: 500, body: "gateway error" }]);
    await expect(
      new IntelSphereClient(makeConfig(["Claude"])).serve({ messages: [] })
    ).rejects.toMatchObject({ exhausted: false });
  });

  it("does not call a request too large for the provider, and fails non-retryably", async () => {
    const calls = stubFetch([]);
    const huge = { messages: [{ role: "user", content: "x".repeat(600_000) }] };

    await expect(
      new IntelSphereClient(makeConfig(["Deepseek"])).serve(huge)
      // exhausted:false matters — a 429 would make the client SDK retry a
      // request that can never fit.
    ).rejects.toMatchObject({ exhausted: false });
    expect(calls).toHaveLength(0);
  });

  it("stops trying a provider only until its quota flag expires", async () => {
    vi.useFakeTimers();
    try {
      stubFetch([
        { status: 401, body: "you have reached daily limit" },
        { status: 200, body: ok("second") },
        { status: 200, body: ok("third") },
      ]);
      const client = new IntelSphereClient(makeConfig(["Claude", "Deepseek"]));
      await client.serve({ messages: [] }); // Claude 401 -> Deepseek serves
      expect((client.status() as any).providers[0].exhausted).toBe(true);

      vi.advanceTimersByTime(31 * 60_000);
      // The flag has aged out, so Claude is retried and serves this time.
      expect((await client.serve({ messages: [] })).provider).toBe("intelsphere:Claude");
    } finally {
      vi.useRealTimers();
    }
  });

  it("fails non-retryably when every configured provider name is unknown", async () => {
    const calls = stubFetch([]);
    // A retryable 429 here would loop the client forever against a list that can
    // never serve anything — the usual cause is a lowercase name in the config.
    await expect(
      new IntelSphereClient(makeConfig(["deepseek"])).serve({ messages: [] })
    ).rejects.toMatchObject({ exhausted: false });
    await expect(
      new IntelSphereClient(makeConfig(["deepseek"])).serve({ messages: [] })
    ).rejects.toThrow(/no known provider/);
    expect(calls).toHaveLength(0);
  });

  it("reports unknown provider names for the startup warning", () => {
    const client = new IntelSphereClient(makeConfig(["Claude", "deepseek", "Nope"]));
    expect(client.unknownProviders).toEqual(["deepseek", "Nope"]);
    expect(client.providerOrder).toEqual(["Claude"]);
  });

  it("stops walking once the whole-turn budget is spent", async () => {
    const config = makeConfig(["Claude", "Deepseek", "Qwen"]);
    config.intelsphere.timeoutMs = 50;
    let call = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        call++;
        await new Promise((r) => setTimeout(r, 60)); // outlives the budget
        return new Response(JSON.stringify({ error: "no choices" }), { status: 200 });
      })
    );

    await expect(new IntelSphereClient(config).serve({ messages: [] })).rejects.toThrow(
      /time budget/
    );
    // Without the budget check the walk would have tried all three.
    expect(call).toBe(1);
  });

  it("aborts the gateway call when the client goes away", async () => {
    const controller = new AbortController();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: any) => {
        controller.abort();
        // Mimic undici: the aborted signal surfaces as an AbortError.
        const err: any = new Error("aborted");
        err.name = "AbortError";
        void init;
        throw err;
      })
    );

    await expect(
      new IntelSphereClient(makeConfig(["Claude"])).serve({ messages: [] }, undefined, controller.signal)
    ).rejects.toThrow(/client closed/);
  });

  it("routes a haiku-class request to the cheap Claude model", () => {
    expect(pickModel("Claude", "claude-haiku-4-5-20251001")).toBe("claude-haiku-4.5");
    expect(pickModel("Claude", "claude-sonnet-4-5-20250929")).toBe("claude-sonnet-4.5");
  });

  it("stops immediately on a bad key rather than trying every provider", async () => {
    const calls = stubFetch([{ status: 403, body: "invalid api key" }]);
    await expect(
      new IntelSphereClient(makeConfig(["Claude", "Deepseek"])).serve({ messages: [] })
    ).rejects.toThrow(/rejected the API key/);
    expect(calls).toHaveLength(1);
  });

  it("records the gateway's remaining-token figure for /status", async () => {
    stubFetch([
      {
        status: 200,
        body: JSON.stringify({
          choices: [{ message: { content: "hi" }, finish_reason: "stop" }],
          model_quota: { daily_remaining_tokens: 4242 },
        }),
      },
    ]);
    const client = new IntelSphereClient(makeConfig(["Claude"]));
    await client.serve({ messages: [] });

    const status = client.status() as any;
    expect(status.providers[0].remainingTokens).toBe(4242);
  });

  it("refuses to run without an API key", async () => {
    const config = makeConfig(["Claude"]);
    config.intelsphere.apiKey = "";
    await expect(new IntelSphereClient(config).serve({ messages: [] })).rejects.toThrow(
      IntelSphereError
    );
  });

  it("resets quota flags on demand", async () => {
    stubFetch([{ status: 401, body: "you have reached daily limit" }, { status: 200, body: ok("hi") }]);
    const client = new IntelSphereClient(makeConfig(["Claude", "Deepseek"]));
    await client.serve({ messages: [] });
    client.resetExhausted();

    expect((client.status() as any).providers.every((p: any) => !p.exhausted)).toBe(true);
  });
});
