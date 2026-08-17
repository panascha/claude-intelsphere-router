// Re-emits a complete Anthropic message as simulated SSE. The IntelSphere
// gateway returns one blocking response, but Claude Code asked for stream:true
// — so we chunk the finished message into a real streaming event sequence.

export interface FakeStreamOptions {
  chunkSizeChars: number;
  chunkDelayMs: number;
}

const encoder = new TextEncoder();

function sse(eventType: string, data: any): Uint8Array {
  return encoder.encode(`event: ${eventType}\ndata: ${JSON.stringify(data)}\n\n`);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function fakeStreamAnthropicMessage(
  message: any,
  opts: FakeStreamOptions
): ReadableStream<Uint8Array> {
  return new ReadableStream({
    async start(controller) {
      controller.enqueue(
        sse("message_start", {
          type: "message_start",
          message: {
            id: message.id,
            type: "message",
            role: "assistant",
            content: [],
            model: message.model,
            stop_reason: null,
            stop_sequence: null,
            usage: { input_tokens: message.usage?.input_tokens ?? 0, output_tokens: 0 },
          },
        })
      );

      const blocks: any[] = Array.isArray(message.content) ? message.content : [];

      for (let index = 0; index < blocks.length; index++) {
        const block = blocks[index];

        if (block.type === "text") {
          controller.enqueue(
            sse("content_block_start", {
              type: "content_block_start",
              index,
              content_block: { type: "text", text: "" },
            })
          );
          const text: string = block.text ?? "";
          for (let i = 0; i < text.length; i += opts.chunkSizeChars) {
            controller.enqueue(
              sse("content_block_delta", {
                type: "content_block_delta",
                index,
                delta: { type: "text_delta", text: text.slice(i, i + opts.chunkSizeChars) },
              })
            );
            if (opts.chunkDelayMs > 0) await sleep(opts.chunkDelayMs);
          }
        } else if (block.type === "tool_use") {
          controller.enqueue(
            sse("content_block_start", {
              type: "content_block_start",
              index,
              content_block: { type: "tool_use", id: block.id, name: block.name, input: {} },
            })
          );
          // No inter-chunk delay here, unlike the text branch above. Smoothing
          // exists so prose arrives at a readable pace; nobody reads streaming
          // tool arguments, and Claude Code cannot start the tool until the
          // JSON is complete — so every ms slept between input_json_deltas is
          // pure added latency. Chunking itself stays, to keep the wire shape
          // identical to a real streaming response.
          const json = JSON.stringify(block.input ?? {});
          for (let i = 0; i < json.length; i += opts.chunkSizeChars) {
            controller.enqueue(
              sse("content_block_delta", {
                type: "content_block_delta",
                index,
                delta: { type: "input_json_delta", partial_json: json.slice(i, i + opts.chunkSizeChars) },
              })
            );
          }
        } else {
          continue;
        }

        controller.enqueue(sse("content_block_stop", { type: "content_block_stop", index }));
      }

      controller.enqueue(
        sse("message_delta", {
          type: "message_delta",
          delta: { stop_reason: message.stop_reason ?? "end_turn", stop_sequence: null },
          usage: { output_tokens: message.usage?.output_tokens ?? 0 },
        })
      );
      controller.enqueue(sse("message_stop", { type: "message_stop" }));
      controller.close();
    },
  });
}
