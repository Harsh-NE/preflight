import { z } from "zod";
const textPart = z.object({ type: z.literal("text"), text: z.string().min(1).max(2000) });
export const postRequestBodySchema = z.object({ id: z.string(), message: z.object({ parts: z.array(textPart) }) });
