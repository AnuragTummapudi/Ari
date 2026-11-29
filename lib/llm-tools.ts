/**
 * Function calling (tool use) for the text-interview path, using the OpenAI-compatible chat-completions
 * format that Sarvam exposes. The model receives JSON-schema tool definitions; when it answers with
 * `tool_calls`, we run the matching function, send the result back as a `tool` message, and ask again.
 * The loop is capped (maxSteps) so a model can never call tools forever.
 */

export type ChatMessage =
  | { role: "system" | "user"; content: string }
  | { role: "assistant"; content: string | null; tool_calls?: ToolCall[] }
  | { role: "tool"; tool_call_id: string; content: string };

export type ToolCall = { id: string; type: "function"; function: { name: string; arguments: string } };

export type ToolDefinition = {
  type: "function";
  function: { name: string; description: string; parameters: Record<string, unknown> };
};

export type ModelReply = { content: string | null; tool_calls?: ToolCall[] };
export type CallModel = (messages: ChatMessage[], options: { tools?: ToolDefinition[]; toolChoice: "auto" | "none" }) => Promise<ModelReply>;
export type ToolExecutor = (args: Record<string, unknown>) => Promise<string> | string;

export const SEARCH_RESUME_TOOL: ToolDefinition = {
  type: "function",
  function: {
    name: "search_resume",
    description: "Search the candidate's resume for passages about a project, skill or claim before asking about it.",
    parameters: {
      type: "object",
      properties: { query: { type: "string", description: "Topic to look up, e.g. \"payments migration\" or \"Kubernetes\"." } },
      required: ["query"],
      additionalProperties: false,
    },
  },
};

const STOP_WORDS = new Set(["the", "and", "for", "with", "that", "this", "from", "about", "your", "you", "was", "were", "are", "have", "has"]);

function tokens(text: string) {
  return text.toLowerCase().split(/[^a-z0-9+#.]+/).filter((word) => word.length > 2 && !STOP_WORDS.has(word));
}

/** Keyword search over resume sentences: score = number of distinct query words found in the sentence. */
export function searchResumeText(resumeText: string | null | undefined, query: string, limit = 3) {
  const queryWords = new Set(tokens(query));
  if (!resumeText || queryWords.size === 0) return [];
  return resumeText
    .split(/(?<=[.!?])\s+|\n+/)
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence.length > 0 && sentence.length <= 600)
    .map((sentence) => ({ sentence, score: new Set(tokens(sentence).filter((word) => queryWords.has(word))).size }))
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((entry) => entry.sentence);
}

function parseArguments(raw: string): Record<string, unknown> {
  try {
    const value = JSON.parse(raw);
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
  } catch { return {}; }
}

/**
 * Run the chat → tool → chat loop. Returns the model's final text, or null if it never produced one.
 * Unknown tools and tool errors are reported back to the model as tool results instead of crashing.
 */
export async function runToolLoop(params: {
  messages: ChatMessage[];
  tools: ToolDefinition[];
  executors: Record<string, ToolExecutor>;
  callModel: CallModel;
  maxSteps?: number;
  onToolCall?: (name: string, args: Record<string, unknown>) => void;
}) {
  const { tools, executors, callModel, maxSteps = 2, onToolCall } = params;
  const messages = [...params.messages];
  for (let step = 0; step <= maxSteps; step += 1) {
    const lastStep = step === maxSteps;
    const reply = await callModel(messages, lastStep ? { toolChoice: "none" } : { tools, toolChoice: "auto" });
    const calls = reply.tool_calls?.filter((call) => call?.type === "function" && call.function?.name) ?? [];
    if (!calls.length || lastStep) return reply.content?.trim() || null;
    messages.push({ role: "assistant", content: reply.content ?? null, tool_calls: calls });
    for (const call of calls) {
      const args = parseArguments(call.function.arguments);
      onToolCall?.(call.function.name, args);
      const executor = executors[call.function.name];
      let result: string;
      try { result = executor ? await executor(args) : `Unknown tool: ${call.function.name}`; }
      catch (error) { result = `Tool failed: ${error instanceof Error ? error.message : "unknown error"}`; }
      messages.push({ role: "tool", tool_call_id: call.id, content: result.slice(0, 4_000) });
    }
  }
  return null;
}
