import type { Key } from "./keys.ts";

export interface EditState {
  text: string;
  cursor: number;
}

/** Apply one key to a single-line text field; returns the next state and whether text changed. */
export function applyEditKey(state: EditState, key: Key): { state: EditState; changed: boolean } {
  const chars = Array.from(state.text);
  let cursor = Math.max(0, Math.min(state.cursor, chars.length));
  let changed = false;

  if (key.type === "char") {
    chars.splice(cursor, 0, key.char);
    cursor += 1;
    changed = true;
  } else if (key.type === "backspace") {
    if (cursor > 0) {
      chars.splice(cursor - 1, 1);
      cursor -= 1;
      changed = true;
    }
  } else if (key.type === "delete") {
    if (cursor < chars.length) {
      chars.splice(cursor, 1);
      changed = true;
    }
  } else if (key.type === "left") {
    cursor = Math.max(0, cursor - 1);
  } else if (key.type === "right") {
    cursor = Math.min(chars.length, cursor + 1);
  } else if (key.type === "home") {
    cursor = 0;
  } else if (key.type === "end") {
    cursor = chars.length;
  } else if (key.type === "ctrl") {
    if (key.key === "a") cursor = 0;
    else if (key.key === "e") cursor = chars.length;
    else if (key.key === "u") {
      chars.splice(0, cursor);
      cursor = 0;
      changed = true;
    } else if (key.key === "k") {
      if (cursor < chars.length) {
        chars.splice(cursor);
        changed = true;
      }
    } else if (key.key === "w") {
      let start = cursor;
      while (start > 0 && chars[start - 1] === " ") start -= 1;
      while (start > 0 && chars[start - 1] !== " ") start -= 1;
      if (start < cursor) {
        chars.splice(start, cursor - start);
        cursor = start;
        changed = true;
      }
    }
  }
  return { state: { text: chars.join(""), cursor }, changed };
}
