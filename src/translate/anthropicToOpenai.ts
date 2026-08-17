// Anthropic /v1/messages request -> OpenAI chat-completions request.
// Adapted from y-router (MIT, github.com/luohy15/y-router) formatRequest.ts.
// Changes from upstream: no model remapping (the router picks provider/model),
// no cache_control (IntelSphere providers are plain OpenAI-compat), image blocks
// degrade to a text placeholder, max_tokens/stop_sequences/top_p passed through.

export interface AnthropicMessagesRequest {
  model: string;
  messages: any[];
  system?: any;
  temperature?: number;
  top_p?: number;
  max_tokens?: number;
  stop_sequences?: string[];
  tools?: any[];
  tool_choice?: any;
  stream?: boolean;
}

/**
 * Ensures every assistant tool_call is immediately followed by a matching
 * tool message and vice versa; drops orphans. OpenAI-strict providers reject
 * unpaired tool_calls/tool messages outright.
 */
function validateOpenAIToolCalls(messages: any[]): any[] {
  const validated: any[] = [];

  for (let i = 0; i < messages.length; i++) {
    const current = { ...messages[i] };

    if (current.role === "assistant" && current.tool_calls) {
      const immediateToolMessages: any[] = [];
      let j = i + 1;
      while (j < messages.length && messages[j].role === "tool") {
        immediateToolMessages.push(messages[j]);
        j++;
      }

      const validToolCalls = current.tool_calls.filter((tc: any) =>
        immediateToolMessages.some((tm) => tm.tool_call_id === tc.id)
      );

      if (validToolCalls.length > 0) {
        current.tool_calls = validToolCalls;
      } else {
        delete current.tool_calls;
      }

      if (current.content || current.tool_calls) {
        validated.push(current);
      } else {
        // Dropping the turn entirely would leave consecutive user messages,
        // which strict OpenAI-compat providers reject with a 400.
        current.content = "[assistant turn omitted]";
        validated.push(current);
      }
    } else if (current.role === "tool") {
      let hasMatchingCall = false;
      for (let k = i - 1; k >= 0; k--) {
        if (messages[k].role === "tool") continue;
        if (messages[k].role === "assistant" && messages[k].tool_calls) {
          hasMatchingCall = messages[k].tool_calls.some(
            (tc: any) => tc.id === current.tool_call_id
          );
        }
        break;
      }
      if (hasMatchingCall) validated.push(current);
    } else {
      validated.push(current);
    }
  }

  return validated;
}

function contentPartToText(part: any): string {
  if (part.type === "text") {
    return typeof part.text === "string" ? part.text : JSON.stringify(part.text);
  }
  if (part.type === "image") {
    return "[image omitted: fallback provider does not receive images]";
  }
  return "";
}

export function formatAnthropicToOpenAI(body: AnthropicMessagesRequest): any {
  const {
    model,
    messages,
    system,
    temperature,
    top_p,
    max_tokens,
    stop_sequences,
    tools,
    tool_choice,
  } = body;

  const openAIMessages = Array.isArray(messages)
    ? messages.flatMap((msg) => {
        const out: any[] = [];

        if (!Array.isArray(msg.content)) {
          if (typeof msg.content === "string") {
            out.push({ role: msg.role, content: msg.content });
          }
          return out;
        }

        if (msg.role === "assistant") {
          let text = "";
          const toolCalls: any[] = [];

          for (const part of msg.content) {
            if (part.type === "tool_use") {
              toolCalls.push({
                id: part.id,
                type: "function",
                function: {
                  name: part.name,
                  arguments: JSON.stringify(part.input),
                },
              });
            } else {
              text += contentPartToText(part) + "\n";
            }
          }

          const assistantMsg: any = { role: "assistant", content: null };
          const trimmed = text.trim();
          if (trimmed) assistantMsg.content = trimmed;
          if (toolCalls.length > 0) assistantMsg.tool_calls = toolCalls;
          if (assistantMsg.content || assistantMsg.tool_calls) out.push(assistantMsg);
        } else if (msg.role === "user") {
          let text = "";
          const toolMessages: any[] = [];

          for (const part of msg.content) {
            if (part.type === "tool_result") {
              toolMessages.push({
                role: "tool",
                tool_call_id: part.tool_use_id,
                content:
                  typeof part.content === "string"
                    ? part.content
                    : Array.isArray(part.content)
                      ? part.content.map(contentPartToText).join("\n")
                      : JSON.stringify(part.content),
              });
            } else {
              text += contentPartToText(part) + "\n";
            }
          }

          // tool results must come before the next user text for strict pairing
          out.push(...toolMessages);
          const trimmed = text.trim();
          if (trimmed) out.push({ role: "user", content: trimmed });
        }
        return out;
      })
    : [];

  const systemText = Array.isArray(system)
    ? system.map((s) => (typeof s === "string" ? s : s.text)).join("\n\n")
    : typeof system === "string"
      ? system
      : "";

  const systemMessages = systemText ? [{ role: "system", content: systemText }] : [];

  const data: any = {
    model,
    messages: [...systemMessages, ...validateOpenAIToolCalls(openAIMessages)],
  };

  if (temperature !== undefined) data.temperature = temperature;
  if (top_p !== undefined) data.top_p = top_p;
  if (max_tokens !== undefined) data.max_tokens = max_tokens;
  if (stop_sequences?.length) data.stop = stop_sequences;

  if (tools?.length) {
    data.tools = tools.map((t: any) => ({
      type: "function",
      function: {
        name: t.name,
        description: t.description,
        parameters: t.input_schema,
      },
    }));
    if (tool_choice) {
      if (tool_choice.type === "tool") {
        data.tool_choice = { type: "function", function: { name: tool_choice.name } };
      } else if (tool_choice.type === "any") {
        data.tool_choice = "required";
      } else if (tool_choice.type === "auto") {
        data.tool_choice = "auto";
      } else if (tool_choice.type === "none") {
        data.tool_choice = "none";
      }
    }
  }

  return data;
}
