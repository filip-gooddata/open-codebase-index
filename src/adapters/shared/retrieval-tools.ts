import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { withNoticeInContent, withRetrievalFallback } from "../../tools/retrieval-fallback.js";

type ToolRegistrar = Pick<ExtensionAPI, "registerTool">;

/** Registers tools whose results say when they were read from a fallback catalog. */
export function withFallbackNotices<Registrar extends ToolRegistrar>(pi: Registrar): ToolRegistrar {
  return {
    registerTool: (definition) => pi.registerTool({
      ...definition,
      async execute(...args) {
        const { value: result, fallback } = await withRetrievalFallback(() => definition.execute(...args));
        if (!fallback) return result;
        const { details } = result;
        return {
          ...result,
          content: withNoticeInContent(result.content, fallback),
          // Search tools return a bare array, whose shape callers rely on.
          ...(typeof details === "object" && details !== null && !Array.isArray(details)
            ? { details: { ...details, indexFallback: fallback } }
            : {}),
        };
      },
    }),
  };
}
