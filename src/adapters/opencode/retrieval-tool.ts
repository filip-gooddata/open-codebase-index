import type { ToolDefinition } from "@opencode-ai/plugin";
import type { z } from "zod";

import { tool } from "@opencode-ai/plugin";

import { prependFallbackNotice, withRetrievalFallback } from "../../tools/retrieval-fallback.js";

/** Defines a tool whose text says when it was read from a fallback catalog. */
export function retrievalTool<Args extends z.ZodRawShape>(input: Parameters<typeof tool<Args>>[0]): ToolDefinition {
  return tool<Args>({
    ...input,
    async execute(args, context) {
      const { value: text, fallback } = await withRetrievalFallback(() => input.execute(args, context));
      return fallback ? prependFallbackNotice(text, fallback) : text;
    },
  });
}
