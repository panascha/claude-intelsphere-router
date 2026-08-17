import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

export interface RouterConfig {
  /** Port the proxy listens on (127.0.0.1 only). */
  port: number;
  intelsphere: {
    /** Your personal IntelSphere key. `INTELSPHERE_API_KEY` in the environment wins over this. */
    apiKey: string;
    /** OpenAI-compatible chat-completions endpoint. */
    endpoint: string;
    /**
     * Providers to try, in order. One key carries a separate daily quota per
     * provider, so when the first is drained the router walks down this list
     * within the same request. Empty = every provider the router knows, in the
     * built-in default order.
     */
    providers: string[];
    /** Per-request output ceiling. Providers reject Claude Code's default 32k. */
    maxOutputTokens: number;
    /**
     * Budget for the WHOLE turn, not one call: each provider attempt gets
     * whatever is left of it. Without a total, a walk of eleven providers that
     * each fail slowly could keep one turn running for the sum of their timeouts.
     */
    timeoutMs: number;
  };
  /**
   * Optional last resort: forward to api.anthropic.com when every provider
   * failed. Off by default, and note that the router forwards the client's own
   * credentials untouched — it has none of its own to add. So this only does
   * something when Claude Code was started with a REAL Anthropic token rather
   * than the dummy one the README suggests; with `dummy` the fallback just
   * returns Anthropic's 401.
   */
  anthropic: {
    enabled: boolean;
    baseUrl: string;
  };
  /** The pool is non-streaming, so a `stream: true` reply is re-emitted as SSE at this pace. */
  fakeStream: {
    chunkSizeChars: number;
    chunkDelayMs: number;
  };
}

const DEFAULTS: RouterConfig = {
  port: 3456,
  intelsphere: {
    apiKey: "",
    endpoint: "https://gen.ai.kku.ac.th/api/v1/chat/completions",
    providers: [],
    maxOutputTokens: 8192,
    timeoutMs: 300_000,
  },
  anthropic: { enabled: false, baseUrl: "https://api.anthropic.com" },
  fakeStream: { chunkSizeChars: 80, chunkDelayMs: 10 },
};

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

export function loadConfig(path = join(repoRoot, "config.local.json")): RouterConfig {
  let raw: Partial<RouterConfig> = {};
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (err: any) {
    if (err.code !== "ENOENT") throw err;
    console.warn(`[config] ${path} not found — falling back to defaults + environment`);
  }

  const config: RouterConfig = {
    ...DEFAULTS,
    ...raw,
    intelsphere: { ...DEFAULTS.intelsphere, ...raw.intelsphere },
    anthropic: { ...DEFAULTS.anthropic, ...raw.anthropic },
    fakeStream: { ...DEFAULTS.fakeStream, ...raw.fakeStream },
  };

  // Environment beats the file so the repo can be run without writing a key to
  // disk at all (`INTELSPHERE_API_KEY=... npm start`).
  const envKey = process.env.INTELSPHERE_API_KEY?.trim();
  if (envKey) config.intelsphere.apiKey = envKey;

  return config;
}
