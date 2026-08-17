// OpenAI chat-completion response -> Anthropic /v1/messages response.
// Adapted from y-router (MIT) formatResponse.ts. Upstream dropped tool_calls
// whenever text content was also present (else-if); this version emits both
// blocks, maps usage, and handles the "length" finish_reason.

let counter = 0;

function nextMessageId(): string {
  return `msg_router_${Date.now()}_${counter++}`;
}

function mapStopReason(finishReason: string | undefined): string {
  switch (finishReason) {
    case "tool_calls":
      return "tool_use";
    case "length":
      return "max_tokens";
    default:
      return "end_turn";
  }
}

export function formatOpenAIToAnthropic(completion: any, model: string): any {
  const choice = completion.choices?.[0];
  if (!choice) {
    throw new Error("Fallback provider returned no choices: " + JSON.stringify(completion).slice(0, 500));
  }

  const content: any[] = [];

  if (choice.message?.content) {
    content.push({ type: "text", text: choice.message.content });
  }
  if (Array.isArray(choice.message?.tool_calls)) {
    for (const tc of choice.message.tool_calls) {
      let input: any = {};
      if (tc.function?.arguments) {
        try {
          input = JSON.parse(tc.function.arguments);
        } catch {
          input = { _raw: tc.function.arguments };
        }
      }
      content.push({
        type: "tool_use",
        id: tc.id ?? `toolu_router_${counter++}`,
        name: tc.function?.name,
        input,
      });
    }
  }

  // Anthropic's message schema rejects an empty content array — pad with an
  // empty text block so Claude Code's parser doesn't crash.
  if (content.length === 0) {
    content.push({ type: "text", text: "" });
  }

  return {
    id: completion.id ?? nextMessageId(),
    type: "message",
    role: "assistant",
    content,
    stop_reason: mapStopReason(choice.finish_reason),
    stop_sequence: null,
    model,
    usage: {
      input_tokens: completion.usage?.prompt_tokens ?? 0,
      output_tokens: completion.usage?.completion_tokens ?? 0,
    },
  };
}
