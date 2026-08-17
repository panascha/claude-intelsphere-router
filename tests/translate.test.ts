import { describe, it, expect } from "vitest";
import { formatAnthropicToOpenAI } from "../src/translate/anthropicToOpenai.js";
import { formatOpenAIToAnthropic } from "../src/translate/openaiToAnthropic.js";
import { fakeStreamAnthropicMessage } from "../src/translate/fakeStream.js";

describe("formatAnthropicToOpenAI", () => {
  it("converts tool_use/tool_result round trip with strict pairing", () => {
    const out = formatAnthropicToOpenAI({
      model: "claude-sonnet-5",
      max_tokens: 1000,
      system: [{ type: "text", text: "be helpful" }],
      messages: [
        { role: "user", content: "list files" },
        {
          role: "assistant",
          content: [
            { type: "text", text: "Listing now." },
            { type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "ls" } },
          ],
        },
        {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "a.txt" }],
        },
      ],
    });

    expect(out.messages[0]).toEqual({ role: "system", content: "be helpful" });
    const assistant = out.messages.find((m: any) => m.role === "assistant");
    expect(assistant.content).toBe("Listing now.");
    expect(assistant.tool_calls[0].function.name).toBe("Bash");
    expect(JSON.parse(assistant.tool_calls[0].function.arguments)).toEqual({ command: "ls" });
    const tool = out.messages.find((m: any) => m.role === "tool");
    expect(tool.tool_call_id).toBe("toolu_1");
    expect(out.max_tokens).toBe(1000);
  });

  it("drops orphaned tool_calls with no matching tool_result", () => {
    const out = formatAnthropicToOpenAI({
      model: "m",
      messages: [
        {
          role: "assistant",
          content: [{ type: "tool_use", id: "toolu_orphan", name: "X", input: {} }],
        },
        { role: "user", content: "hi" },
      ],
    });
    expect(out.messages.some((m: any) => m.tool_calls)).toBe(false);
    expect(out.messages.some((m: any) => m.role === "tool")).toBe(false);
  });

  it("replaces orphan-only assistant turn with placeholder — no consecutive user roles", () => {
    const out = formatAnthropicToOpenAI({
      model: "m",
      messages: [
        { role: "user", content: "do it" },
        {
          role: "assistant",
          content: [{ type: "tool_use", id: "toolu_orphan", name: "X", input: {} }],
        },
        { role: "user", content: "still there?" },
      ],
    });

    const roles = out.messages.map((m: any) => m.role);
    expect(roles).toEqual(["user", "assistant", "user"]);
    const assistant = out.messages[1];
    expect(assistant.content).toBe("[assistant turn omitted]");
    expect(assistant.tool_calls).toBeUndefined();
    for (let i = 1; i < roles.length; i++) {
      expect(roles[i] === "user" && roles[i - 1] === "user").toBe(false);
    }
  });

  it("degrades image blocks to placeholder text", () => {
    const out = formatAnthropicToOpenAI({
      model: "m",
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "what is this" },
            { type: "image", source: { type: "base64", data: "xxx" } },
          ],
        },
      ],
    });
    expect(out.messages[0].content).toContain("image omitted");
  });

  it("converts tools and tool_choice", () => {
    const out = formatAnthropicToOpenAI({
      model: "m",
      messages: [{ role: "user", content: "hi" }],
      tools: [{ name: "Bash", description: "run", input_schema: { type: "object" } }],
      tool_choice: { type: "any" },
    });
    expect(out.tools[0].function.name).toBe("Bash");
    expect(out.tool_choice).toBe("required");
  });
});

describe("formatOpenAIToAnthropic", () => {
  it("keeps BOTH text and tool_calls (upstream y-router bug)", () => {
    const msg = formatOpenAIToAnthropic(
      {
        id: "cmpl-1",
        choices: [
          {
            finish_reason: "tool_calls",
            message: {
              content: "Running ls now.",
              tool_calls: [
                { id: "call_1", function: { name: "Bash", arguments: '{"command":"ls"}' } },
              ],
            },
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 5 },
      },
      "claude-sonnet-5"
    );

    expect(msg.content).toHaveLength(2);
    expect(msg.content[0]).toEqual({ type: "text", text: "Running ls now." });
    expect(msg.content[1].type).toBe("tool_use");
    expect(msg.content[1].input).toEqual({ command: "ls" });
    expect(msg.stop_reason).toBe("tool_use");
    expect(msg.usage).toEqual({ input_tokens: 10, output_tokens: 5 });
  });

  it("maps length finish_reason to max_tokens", () => {
    const msg = formatOpenAIToAnthropic(
      { choices: [{ finish_reason: "length", message: { content: "cut" } }] },
      "m"
    );
    expect(msg.stop_reason).toBe("max_tokens");
  });

  it("pads empty completion with minimal text block (Anthropic rejects empty content)", () => {
    const msg = formatOpenAIToAnthropic(
      { choices: [{ finish_reason: "stop", message: {} }] },
      "m"
    );
    expect(msg.content).toEqual([{ type: "text", text: "" }]);
    expect(msg.stop_reason).toBe("end_turn");
  });

  it("survives malformed tool arguments JSON", () => {
    const msg = formatOpenAIToAnthropic(
      {
        choices: [
          {
            finish_reason: "tool_calls",
            message: { tool_calls: [{ id: "c", function: { name: "X", arguments: "{oops" } }] },
          },
        ],
      },
      "m"
    );
    expect(msg.content[0].input).toEqual({ _raw: "{oops" });
  });
});

describe("fakeStreamAnthropicMessage", () => {
  async function collectSSE(stream: ReadableStream<Uint8Array>): Promise<string[]> {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    let all = "";
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      all += decoder.decode(value);
    }
    return all.split("\n\n").filter(Boolean);
  }

  it("emits full Anthropic SSE event sequence for text + tool_use", async () => {
    const events = await collectSSE(
      fakeStreamAnthropicMessage(
        {
          id: "msg_1",
          model: "m",
          stop_reason: "tool_use",
          usage: { input_tokens: 3, output_tokens: 7 },
          content: [
            { type: "text", text: "hello world" },
            { type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "ls" } },
          ],
        },
        { chunkSizeChars: 5, chunkDelayMs: 0 }
      )
    );

    const types = events.map((e) => /event: (\S+)/.exec(e)?.[1]);
    expect(types[0]).toBe("message_start");
    expect(types).toContain("content_block_start");
    expect(types).toContain("content_block_delta");
    expect(types).toContain("content_block_stop");
    expect(types.at(-2)).toBe("message_delta");
    expect(types.at(-1)).toBe("message_stop");

    const textDeltas = events
      .filter((e) => e.includes("text_delta"))
      .map((e) => JSON.parse(e.split("data: ")[1]!).delta.text)
      .join("");
    expect(textDeltas).toBe("hello world");

    const jsonDeltas = events
      .filter((e) => e.includes("input_json_delta"))
      .map((e) => JSON.parse(e.split("data: ")[1]!).delta.partial_json)
      .join("");
    expect(JSON.parse(jsonDeltas)).toEqual({ command: "ls" });

    const messageDelta = JSON.parse(events.at(-2)!.split("data: ")[1]!);
    expect(messageDelta.delta.stop_reason).toBe("tool_use");
    expect(messageDelta.usage.output_tokens).toBe(7);
  });

  // chunkDelayMs paces prose so it reads like real streaming. Tool arguments
  // get no such benefit — the client cannot act on partial JSON — so the delay
  // must apply to text blocks only.
  it("paces text chunks but never delays tool_use chunks", async () => {
    const base = {
      id: "msg_2",
      model: "m",
      stop_reason: "tool_use",
      usage: { input_tokens: 1, output_tokens: 1 },
    };
    // 20 chars at chunkSizeChars 2 = 10 chunks; at 50 ms that is ~500 ms if paced.
    const opts = { chunkSizeChars: 2, chunkDelayMs: 50 };

    const toolStart = Date.now();
    const toolEvents = await collectSSE(
      fakeStreamAnthropicMessage(
        { ...base, content: [{ type: "tool_use", id: "toolu_2", name: "Bash", input: { command: "0123456789" } }] },
        opts
      )
    );
    const toolElapsed = Date.now() - toolStart;

    const textStart = Date.now();
    await collectSSE(
      fakeStreamAnthropicMessage({ ...base, content: [{ type: "text", text: "0123456789abcdefghij" }] }, opts)
    );
    const textElapsed = Date.now() - textStart;

    // The tool_use JSON is long enough that any per-chunk sleep would show.
    expect(toolEvents.filter((e) => e.includes("input_json_delta")).length).toBeGreaterThan(5);
    expect(toolElapsed).toBeLessThan(100);
    // Text still paced — guards against the delay being dropped from both branches.
    expect(textElapsed).toBeGreaterThan(toolElapsed);
    expect(textElapsed).toBeGreaterThan(200);
  });
});
