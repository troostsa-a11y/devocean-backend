import { openai } from "@workspace/integrations-openai-ai-server";
import { lodgeTools } from "../beds24/tool";
import { MAX_COMPLETION_TOKENS, MAX_MODEL_ROUNDS, MAX_TOOLS_PER_TURN } from "../security/abuse";

/**
 * Marin's written-chat reply, using the Responses API.
 *
 * Chat Completions only accepts tools on GPT-6 models with reasoning turned off,
 * and without reasoning the model repeats itself and skips availability lookups.
 * The Responses API also labels working notes ("commentary") separately from the
 * answer, so notes can be kept away from the guest.
 */
const TEXT_CHAT_RULE = `

TEXT CHAT REPLY: This is a written chat. Start directly with the answer. Never announce what you are about to explain, and never give the same answer twice in one reply. A brief acknowledgement is allowed only immediately before a tool call. When converting several prices to one currency, call convert_currency once and apply the returned rate to every price; give the converted amount for each price you quote. Contact details here are typed, not heard: save an email address or phone number exactly as the guest wrote it, in its own field, and do not spell it back or ask the guest to confirm it unless it is clearly incomplete.`;

const tools = lodgeTools.map((tool) => ({
  type: "function" as const,
  name: tool.function.name,
  description: tool.function.description,
  parameters: tool.function.parameters as Record<string, unknown>,
  strict: false,
}));

type ReplyOptions = {
  model: string;
  instructions: string;
  history: { role: "user" | "assistant"; content: string }[];
  signal: AbortSignal;
  onText: (text: string) => void;
  runTool: (name: string, args: string) => Promise<string>;
};

export async function streamTextReply({ model, instructions, history, signal, onText, runTool }: ReplyOptions): Promise<string> {
  const input: any[] = [...history];
  let reply = "";
  let toolsUsed = 0;
  const emit = (text: string) => { reply += text; onText(text); };

  for (let round = 0; round < MAX_MODEL_ROUNDS && !signal.aborted; round++) {
    const stream = await openai.responses.create({
      model,
      instructions: instructions + TEXT_CHAT_RULE,
      input,
      reasoning: { effort: "low" },
      max_output_tokens: MAX_COMPLETION_TOKENS,
      // Guest conversations are not stored at OpenAI, so reasoning is passed back between rounds.
      store: false,
      include: ["reasoning.encrypted_content"],
      ...(round < MAX_MODEL_ROUNDS - 1 && toolsUsed < MAX_TOOLS_PER_TURN
        ? { tools, parallel_tool_calls: false } : {}),
      stream: true,
    }, { signal, timeout: 60_000, maxRetries: 0 });

    const commentaryItems = new Set<number>();
    let commentary = "";
    let answered = false;
    let output: any[] | undefined;
    for await (const event of stream) {
      if (event.type === "response.output_item.added") {
        if (event.item.type === "message" && event.item.phase === "commentary") commentaryItems.add(event.output_index);
        // Show "let me check" only when a lookup really follows and nothing was said yet.
        if (event.item.type === "function_call" && commentary.trim() && !reply) {
          emit(`${commentary.trim()}\n\n`);
          commentary = "";
        }
      } else if (event.type === "response.output_text.delta") {
        if (commentaryItems.has(event.output_index)) commentary += event.delta;
        else { answered = true; emit(event.delta); }
      } else if (event.type === "response.completed" || event.type === "response.incomplete") {
        output = event.response.output;
      } else if (event.type === "response.failed" || event.type === "error") {
        throw new Error("OpenAI text reply failed");
      }
    }
    if (!output) throw new Error("OpenAI text reply ended early");

    const calls = output.filter((item) => item.type === "function_call" && item.status !== "incomplete");
    if (calls.length === 0) {
      if (!answered) {
        if (!commentary.trim()) throw new Error("OpenAI text reply was empty");
        emit(commentary.trim());
      }
      break;
    }
    input.push(...output);
    for (const call of calls) {
      const result = ++toolsUsed <= MAX_TOOLS_PER_TURN
        ? await runTool(call.name, call.arguments)
        : JSON.stringify({ error: "tool_limit", note: "Please answer with the information already available." });
      input.push({ type: "function_call_output", call_id: call.call_id, output: result });
    }
  }
  return reply;
}
