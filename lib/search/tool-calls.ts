/** One Gateway tool call and its result, as the Search API pipeline records it. */
export type ToolCall = {
  /** Request id of the call. */
  toolUseId: string;
  /** Full Gateway tool name, e.g. "service-area___find_service_area". */
  name: string;
  /** Short tool name after the last "___", e.g. "find_service_area". */
  tool: string;
  input: unknown;
  /** Parsed result, or null when the call failed before returning one. */
  result: unknown;
  resultText: string;
  isError: boolean;
  /** Epoch milliseconds, for the trace subsegment. */
  startedAt?: number;
  endedAt?: number;
};

/** Parses tool-result text. A result can be an MCP envelope whose content holds the JSON text. */
export function parseToolResult(text: string): unknown {
  let value: unknown = tryJson(text);
  for (let i = 0; i < 2; i++) {
    const inner = mcpText(value);
    if (inner === null) break;
    value = tryJson(inner);
  }
  return value;
}

function tryJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function mcpText(value: unknown): string | null {
  if (!value || typeof value !== "object" || !("content" in value)) return null;
  const content = (value as { content: unknown }).content;
  if (!Array.isArray(content)) return null;
  const texts = content.filter((c) => c && typeof c === "object" && (c as { type?: unknown }).type === "text");
  if (texts.length !== 1) return null;
  const t = (texts[0] as { text?: unknown }).text;
  return typeof t === "string" ? t : null;
}
