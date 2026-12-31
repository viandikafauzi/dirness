import { utf8ByteLength } from "../platform/text.ts";

export const SPILL_HEAD_CHARS = 6000;
export const SPILL_TAIL_CHARS = 4000;

function headWholeLines(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const cut = text.lastIndexOf("\n", maxChars);
  return text.slice(0, cut > 0 ? cut : maxChars);
}

function tailWholeLines(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const start = text.length - maxChars;
  const newline = text.indexOf("\n", start);
  return text.slice(newline !== -1 && newline < text.length - 1 ? newline + 1 : start);
}

export function countLines(text: string): number {
  if (text === "") return 0;
  let count = 0;
  for (const ch of text) if (ch === "\n") count += 1;
  return text.endsWith("\n") ? count : count + 1;
}

/**
 * The model-visible replacement for a spilled tool result: size marker,
 * whole-line head and tail, and the path to the full file.
 */
export function spillSummary(fullText: string, path: string): string {
  const head = headWholeLines(fullText, SPILL_HEAD_CHARS);
  const tail = tailWholeLines(fullText, SPILL_TAIL_CHARS);
  const lines = countLines(fullText);
  const bytes = utf8ByteLength(fullText);
  const marker = `[output too large to inline: ${bytes} bytes, ${lines} lines; full output: ${path}]`;
  const parts = [marker, head];
  if (head.length + tail.length < fullText.length) parts.push("[... middle omitted ...]");
  parts.push(tail);
  return parts.join("\n");
}

/** Make a provider tool-call id safe for use as a file name in tool-output/. */
export function safeFileName(id: string): string {
  const cleaned = id.replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 80);
  return cleaned === "" ? "out" : cleaned;
}
