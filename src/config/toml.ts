// Minimal TOML reader for dirness config files.
//
// Supported: tables, dotted and quoted keys, basic and literal strings,
// integers, floats, booleans, arrays (multi-line, nested, trailing comma),
// comments. Not supported: multi-line strings, inline tables, arrays of
// tables, dates. Those are rejected with a file:line:column error.

export class TomlParseError extends Error {
  constructor(
    readonly file: string,
    readonly line: number,
    readonly column: number,
    message: string,
  ) {
    super(`${file}:${line}:${column}: ${message}`);
    this.name = "TomlParseError";
  }
}

type Table = Record<string, unknown>;

export function parseToml(text: string, file: string): Table {
  return new Parser(text, file).parseDocument();
}

function isTable(value: unknown): value is Table {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

class Parser {
  private pos = 0;
  private line = 1;
  private col = 1;
  private readonly root: Table = {};
  private readonly declaredTables = new Set<string>();

  constructor(
    private readonly text: string,
    private readonly file: string,
  ) {}

  parseDocument(): Table {
    let current = this.root;
    for (;;) {
      this.skipBlankLines();
      if (this.atEnd()) break;
      if (this.peek() === "[") {
        current = this.parseTableHeader();
      } else {
        this.parseKeyValue(current);
      }
    }
    return this.root;
  }

  // ---------------------------------------------------------------- scanning

  private atEnd(): boolean {
    return this.pos >= this.text.length;
  }

  private peek(offset = 0): string {
    return this.text[this.pos + offset] ?? "";
  }

  private advance(): string {
    const c = this.text[this.pos] ?? "";
    this.pos += 1;
    if (c === "\n") {
      this.line += 1;
      this.col = 1;
    } else {
      this.col += 1;
    }
    return c;
  }

  private fail(message: string): never {
    throw new TomlParseError(this.file, this.line, this.col, message);
  }

  private skipSpaces(): void {
    while (!this.atEnd()) {
      const c = this.peek();
      if (c === " " || c === "\t" || c === "\r") this.advance();
      else break;
    }
  }

  private skipComment(): void {
    if (this.peek() !== "#") return;
    while (!this.atEnd() && this.peek() !== "\n") this.advance();
  }

  private skipBlankLines(): void {
    for (;;) {
      const c = this.peek();
      if (c === " " || c === "\t" || c === "\r" || c === "\n") {
        this.advance();
      } else if (c === "#") {
        this.skipComment();
      } else {
        break;
      }
    }
  }

  private skipArrayWhitespace(): void {
    for (;;) {
      const c = this.peek();
      if (c === " " || c === "\t" || c === "\r" || c === "\n") this.advance();
      else if (c === "#") this.skipComment();
      else break;
    }
  }

  private expectLineEnd(): void {
    this.skipSpaces();
    this.skipComment();
    if (this.atEnd()) return;
    if (this.peek() === "\r") this.advance();
    if (this.peek() === "\n") {
      this.advance();
      return;
    }
    this.fail("unexpected characters after value");
  }

  // ------------------------------------------------------------------- keys

  private parseTableHeader(): Table {
    this.advance(); // [
    if (this.peek() === "[") this.fail("arrays of tables are not supported");
    this.skipSpaces();
    const path = this.parseKeyPath();
    this.skipSpaces();
    if (this.peek() !== "]") this.fail("expected ']' to close a table header");
    this.advance();
    this.expectLineEnd();
    const name = path.join(".");
    if (this.declaredTables.has(name)) this.fail(`duplicate table [${name}]`);
    this.declaredTables.add(name);
    return this.resolveTable(path);
  }

  private parseKeyPath(): string[] {
    const parts = [this.parseKeySegment()];
    for (;;) {
      this.skipSpaces();
      if (this.peek() !== ".") break;
      this.advance();
      this.skipSpaces();
      parts.push(this.parseKeySegment());
    }
    return parts;
  }

  private parseKeySegment(): string {
    if (this.peek() === '"') return this.parseBasicString();
    if (this.peek() === "'") return this.parseLiteralString();
    let out = "";
    while (!this.atEnd() && /[A-Za-z0-9_-]/.test(this.peek())) {
      out += this.advance();
    }
    if (out === "") this.fail("expected a key");
    return out;
  }

  private resolveTable(path: string[]): Table {
    let table = this.root;
    for (const key of path) {
      if (!Object.prototype.hasOwnProperty.call(table, key)) table[key] = {};
      const next = table[key];
      if (!isTable(next)) this.fail(`table [${path.join(".")}] conflicts with an existing value`);
      table = next;
    }
    return table;
  }

  private parseKeyValue(current: Table): void {
    const path = this.parseKeyPath();
    this.skipSpaces();
    if (this.peek() !== "=") this.fail("expected '=' after a key");
    this.advance();
    this.skipSpaces();
    const value = this.parseValue();
    this.expectLineEnd();
    this.assign(current, path, value);
  }

  private assign(current: Table, path: string[], value: unknown): void {
    let table = current;
    for (let i = 0; i < path.length - 1; i++) {
      const key = path[i] as string;
      if (!Object.prototype.hasOwnProperty.call(table, key)) table[key] = {};
      const next = table[key];
      if (!isTable(next)) this.fail(`key "${path.join(".")}" conflicts with an existing value`);
      table = next;
    }
    const last = path[path.length - 1] as string;
    if (Object.prototype.hasOwnProperty.call(table, last)) this.fail(`duplicate key "${path.join(".")}"`);
    table[last] = value;
  }

  // ----------------------------------------------------------------- values

  private parseValue(): unknown {
    this.skipSpaces();
    if (this.atEnd()) this.fail("expected a value");
    const c = this.peek();
    if (c === '"') return this.parseBasicString();
    if (c === "'") return this.parseLiteralString();
    if (c === "[") return this.parseArray();
    if (c === "t" || c === "f") {
      let word = "";
      while (/[A-Za-z]/.test(this.peek())) word += this.advance();
      if (word === "true") return true;
      if (word === "false") return false;
      this.fail(`invalid value "${word}"`);
    }
    if (c === "+" || c === "-" || (c >= "0" && c <= "9")) return this.parseNumber();
    this.fail("unsupported value");
  }

  private parseArray(): unknown[] {
    this.advance(); // [
    const out: unknown[] = [];
    for (;;) {
      this.skipArrayWhitespace();
      if (this.atEnd()) this.fail("unterminated array");
      if (this.peek() === "]") {
        this.advance();
        return out;
      }
      out.push(this.parseValue());
      this.skipArrayWhitespace();
      if (this.peek() === ",") {
        this.advance();
        continue;
      }
      if (this.peek() === "]") {
        this.advance();
        return out;
      }
      this.fail("expected ',' or ']' in an array");
    }
  }

  private parseNumber(): number {
    let raw = "";
    while (!this.atEnd()) {
      const c = this.peek();
      if (c === " " || c === "\t" || c === "\n" || c === "\r" || c === "," || c === "]" || c === "#") break;
      raw += this.advance();
    }
    const clean = raw.replace(/_/g, "");
    if (/^[+-]?\d+$/.test(clean)) {
      const value = Number(clean);
      if (!Number.isSafeInteger(value)) this.fail("integer is out of range");
      return value;
    }
    if (/^[+-]?\d+\.\d+(?:[eE][+-]?\d+)?$/.test(clean) || /^[+-]?\d+[eE][+-]?\d+$/.test(clean)) {
      const value = Number(clean);
      if (!Number.isFinite(value)) this.fail("invalid number");
      return value;
    }
    this.fail(`invalid number "${raw}"`);
  }

  private parseBasicString(): string {
    if (this.peek() === '"' && this.peek(1) === '"' && this.peek(2) === '"') {
      this.fail("multi-line strings are not supported");
    }
    this.advance(); // opening quote
    let out = "";
    for (;;) {
      if (this.atEnd()) this.fail("unterminated string");
      const c = this.peek();
      if (c === '"') {
        this.advance();
        return out;
      }
      if (c === "\n") this.fail("unterminated string");
      if (c === "\\") {
        this.advance();
        const esc = this.peek();
        const simple: Record<string, string> = {
          b: "\b",
          t: "\t",
          n: "\n",
          f: "\f",
          r: "\r",
          '"': '"',
          "\\": "\\",
        };
        if (Object.prototype.hasOwnProperty.call(simple, esc)) {
          out += simple[esc];
          this.advance();
        } else if (esc === "u") {
          this.advance();
          out += this.parseHexEscape(4);
        } else if (esc === "U") {
          this.advance();
          out += this.parseHexEscape(8);
        } else {
          this.fail(`unsupported escape "\\${esc}"`);
        }
      } else {
        out += this.advance();
      }
    }
  }

  private parseHexEscape(length: number): string {
    let hex = "";
    for (let i = 0; i < length; i++) {
      const c = this.peek();
      if (!/[0-9a-fA-F]/.test(c)) this.fail("invalid unicode escape");
      hex += this.advance();
    }
    const codePoint = Number.parseInt(hex, 16);
    try {
      return String.fromCodePoint(codePoint);
    } catch {
      this.fail("invalid unicode escape");
    }
  }

  private parseLiteralString(): string {
    if (this.peek() === "'" && this.peek(1) === "'" && this.peek(2) === "'") {
      this.fail("multi-line strings are not supported");
    }
    this.advance(); // opening quote
    let out = "";
    for (;;) {
      if (this.atEnd()) this.fail("unterminated string");
      const c = this.peek();
      if (c === "'") {
        this.advance();
        return out;
      }
      if (c === "\n") this.fail("unterminated string");
      out += this.advance();
    }
  }
}
