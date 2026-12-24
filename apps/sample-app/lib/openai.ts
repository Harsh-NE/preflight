import OpenAI from "openai";

// Reads OPENAI_BASE_URL like any real app. Under Preflight it points at the mock provider,
// so no request ever reaches OpenAI and no real key is needed.
// Not a key: a placeholder the mock provider accepts and OpenAI rejects.
const MOCK_ONLY_PLACEHOLDER = "preflight-mock-placeholder";

export const MODEL = process.env.OPENAI_MODEL ?? "gpt-4o-mini";

export const openai = new OpenAI({
  apiKey: process.env.OPENAI_API_KEY || MOCK_ONLY_PLACEHOLDER,
  baseURL: process.env.OPENAI_BASE_URL,
  maxRetries: 0,
});

// A second client left on the SDK's default retries, the way many apps leave it.
export const openaiDefaultRetries = new OpenAI({
  apiKey: process.env.OPENAI_API_KEY || MOCK_ONLY_PLACEHOLDER,
  baseURL: process.env.OPENAI_BASE_URL,
});
