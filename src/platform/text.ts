export function utf8ByteLength(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

/** Clip to at most maxBytes UTF-8 bytes without splitting a code point. */
export function clipToBytes(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  let out = "";
  let bytes = 0;
  for (const ch of text) {
    const size = Buffer.byteLength(ch, "utf8");
    if (bytes + size > maxBytes) break;
    out += ch;
    bytes += size;
  }
  return out;
}
