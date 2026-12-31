// Minimal line-based TOML patcher: replaces one key inside one table while
// preserving the rest of the file (comments, ordering, other keys). It only
// writes already-validated literal values; it is not a general serializer.

const SECTION_HEADER = /^\s*\[([^\]]+)\]\s*(#.*)?$/;

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Bracket/brace depth of a TOML value fragment, ignoring quoted strings. */
function bracketBalance(text: string): number {
  let balance = 0;
  let quote: string | null = null;
  let escaped = false;
  for (const char of text) {
    if (quote !== null) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'") quote = char;
    else if (char === "[" || char === "{") balance += 1;
    else if (char === "]" || char === "}") balance -= 1;
  }
  return balance;
}

/**
 * Set `key = rawValue` in `[section]` (empty section = top level). The key is
 * replaced in place when present, otherwise inserted at the end of the
 * section, appending the section at the end of the file when missing.
 */
export function patchTomlRaw(text: string, section: string, key: string, rawValue: string): string {
  const lines = text === "" ? [] : text.replace(/\n+$/, "").split("\n");
  const sectionName = (index: number): string | null => {
    const match = SECTION_HEADER.exec(lines[index] ?? "");
    return match === null ? null : (match[1] ?? "").trim();
  };

  let start = 0;
  let end = lines.length;
  if (section !== "") {
    let sectionStart = -1;
    for (let i = 0; i < lines.length; i += 1) {
      if (sectionName(i) === section) {
        sectionStart = i;
        break;
      }
    }
    if (sectionStart === -1) {
      if (lines.length > 0 && (lines[lines.length - 1] ?? "").trim() !== "") lines.push("");
      lines.push(`[${section}]`, `${key} = ${rawValue}`);
      return `${lines.join("\n")}\n`;
    }
    start = sectionStart;
    for (let i = sectionStart + 1; i < lines.length; i += 1) {
      if (sectionName(i) !== null) {
        end = i;
        break;
      }
    }
  } else {
    for (let i = 0; i < lines.length; i += 1) {
      if (sectionName(i) !== null) {
        end = i;
        break;
      }
    }
  }

  const keyPattern = new RegExp(`^\\s*${escapeRegExp(key)}\\s*=`);
  const firstSearchable = section === "" ? 0 : start + 1;
  for (let i = firstSearchable; i < end; i += 1) {
    const line = lines[i] ?? "";
    if (keyPattern.test(line)) {
      const indent = /^\s*/.exec(line)?.[0] ?? "";
      // Consume continuation lines when the old value is a multi-line array/table.
      let lastLine = i;
      const equalsAt = line.indexOf("=");
      let balance = bracketBalance(line.slice(equalsAt + 1));
      while (balance > 0 && lastLine + 1 < end) {
        lastLine += 1;
        balance += bracketBalance(lines[lastLine] ?? "");
      }
      lines.splice(i, lastLine - i + 1, `${indent}${key} = ${rawValue}`);
      return `${lines.join("\n")}\n`;
    }
  }

  let insertAt = end;
  while (insertAt > firstSearchable && (lines[insertAt - 1] ?? "").trim() === "") insertAt -= 1;
  lines.splice(insertAt, 0, `${key} = ${rawValue}`);
  return `${lines.join("\n")}\n`;
}
