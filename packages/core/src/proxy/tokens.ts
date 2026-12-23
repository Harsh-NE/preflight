import { getEncoding, type Tiktoken } from "js-tiktoken";

let enc: Tiktoken | null = null;

function encoder(): Tiktoken {
  // o200k_base is the tokenizer of OpenAI's current GPT models.
  enc ??= getEncoding("o200k_base");
  return enc;
}

export function countTextTokens(text: string): number {
  if (!text) return 0;
  return encoder().encode(text).length;
}

type ContentPart = { type?: string; text?: string };
type ChatMessage = { role?: string; content?: string | ContentPart[] | null; name?: string };

/**
 * Prompt tokens for a chat completions request: the tokenizer count of every
 * message plus OpenAI's documented per-message framing (3 per message, 3 to prime the reply).
 */
export function countPromptTokens(messages: unknown): number {
  if (!Array.isArray(messages)) return 0;
  let total = 3;
  for (const raw of messages as ChatMessage[]) {
    total += 3;
    const c = raw?.content;
    if (typeof c === "string") total += countTextTokens(c);
    else if (Array.isArray(c)) for (const part of c) if (typeof part?.text === "string") total += countTextTokens(part.text);
    if (raw?.name) total += 1;
  }
  return total;
}
