// Minimal key parser for raw terminal input chunks.

export type Key =
  | { type: "char"; char: string }
  | { type: "enter" }
  | { type: "backspace" }
  | { type: "delete" }
  | { type: "tab" }
  | { type: "escape" }
  | { type: "up" }
  | { type: "down" }
  | { type: "left" }
  | { type: "right" }
  | { type: "home" }
  | { type: "end" }
  | { type: "ctrl"; key: string };

const CONTROL_KEYS: Record<string, string> = {
  "\x01": "a",
  "\x03": "c",
  "\x04": "d",
  "\x05": "e",
  "\x0b": "k",
  "\x0c": "l",
  "\x15": "u",
  "\x17": "w",
};

/** Known ESC [ ... / ESC O ... sequences; anything unknown is dropped as escape. */
function parseEscape(chars: string[], start: number): { key: Key; next: number } {
  const second = chars[start + 1];
  if (second === undefined) return { key: { type: "escape" }, next: start + 1 };
  if (second !== "[" && second !== "O") {
    return { key: { type: "escape" }, next: start + 1 };
  }
  // Collect until a final byte in @-~ (CSI final byte).
  let end = start + 2;
  while (end < chars.length) {
    const code = chars[end]!.charCodeAt(0);
    if (code >= 0x40 && code <= 0x7e) break;
    end += 1;
  }
  if (end >= chars.length) return { key: { type: "escape" }, next: start + 1 };
  const body = chars.slice(start + 2, end).join("");
  const final = chars[end]!;
  const consumed = end + 1;

  const map: Record<string, Key> = {
    A: { type: "up" },
    B: { type: "down" },
    C: { type: "right" },
    D: { type: "left" },
    H: { type: "home" },
    F: { type: "end" },
  };
  if ((second === "O" || (second === "[" && body === "")) && map[final] !== undefined) {
    return { key: map[final]!, next: consumed };
  }
  if (final === "~") {
    if (body === "1" || body === "7") return { key: { type: "home" }, next: consumed };
    if (body === "4" || body === "8") return { key: { type: "end" }, next: consumed };
    if (body === "3") return { key: { type: "delete" }, next: consumed };
    // Bracketed paste markers are ignored; paste content arrives as normal chars.
    if (body === "200" || body === "201") return { key: { type: "escape" }, next: consumed };
  }
  if (final === "Z") return { key: { type: "tab" }, next: consumed };
  return { key: { type: "escape" }, next: consumed };
}

export function parseKeys(input: string): Key[] {
  const chars = Array.from(input);
  const keys: Key[] = [];
  let index = 0;
  while (index < chars.length) {
    const char = chars[index]!;
    const control = CONTROL_KEYS[char];
    if (control !== undefined) {
      keys.push({ type: "ctrl", key: control });
      index += 1;
      continue;
    }
    if (char === "\x1b") {
      const parsed = parseEscape(chars, index);
      // Ignore stray escape from bracketed paste markers.
      if (parsed.key.type !== "escape" || chars[index + 1] === undefined) keys.push(parsed.key);
      index = parsed.next;
      continue;
    }
    if (char === "\r" || char === "\n") {
      keys.push({ type: "enter" });
      index += 1;
      continue;
    }
    if (char === "\x7f" || char === "\b") {
      keys.push({ type: "backspace" });
      index += 1;
      continue;
    }
    if (char === "\t") {
      keys.push({ type: "tab" });
      index += 1;
      continue;
    }
    const code = char.codePointAt(0) ?? 0;
    if (code >= 0x20 && code !== 0x7f) keys.push({ type: "char", char });
    index += 1;
  }
  return keys;
}
