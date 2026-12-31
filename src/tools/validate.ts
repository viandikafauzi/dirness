// Tiny JSON Schema validator for tool arguments. Supports the subset the tool
// schemas use: type, properties, required, additionalProperties, items,
// enum, minimum, maximum, minLength, maxLength, minItems, maxItems, pattern.

export function validateArguments(schema: unknown, value: unknown): string | null {
  return check(schema, value, "");
}

function label(path: string): string {
  return path === "" ? "arguments" : `"${path}"`;
}

function joinPath(path: string, key: string): string {
  return path === "" ? key : `${path}.${key}`;
}

function matchesType(type: string, value: unknown): boolean {
  switch (type) {
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "boolean":
      return typeof value === "boolean";
    case "array":
      return Array.isArray(value);
    case "object":
      return value !== null && typeof value === "object" && !Array.isArray(value);
    case "null":
      return value === null;
    default:
      return true;
  }
}

function check(schema: unknown, value: unknown, path: string): string | null {
  if (schema === true) return null;
  if (schema === false) return `${label(path)} is not allowed`;
  if (typeof schema !== "object" || schema === null || Array.isArray(schema)) return null;
  const s = schema as Record<string, unknown>;

  if (typeof s.type === "string" || Array.isArray(s.type)) {
    const types = Array.isArray(s.type) ? (s.type as string[]) : [s.type as string];
    if (!types.some((type) => matchesType(type, value))) {
      return `${label(path)} must be ${types.join(" or ")}`;
    }
  }

  if (Array.isArray(s.enum)) {
    if (!s.enum.some((candidate) => JSON.stringify(candidate) === JSON.stringify(value))) {
      return `${label(path)} must be one of: ${JSON.stringify(s.enum)}`;
    }
  }

  if (typeof value === "string") {
    if (typeof s.minLength === "number" && value.length < s.minLength) {
      return `${label(path)} is too short (min ${s.minLength})`;
    }
    if (typeof s.maxLength === "number" && value.length > s.maxLength) {
      return `${label(path)} is too long (max ${s.maxLength})`;
    }
    if (typeof s.pattern === "string") {
      let pattern: RegExp | null = null;
      try {
        pattern = new RegExp(s.pattern);
      } catch {
        pattern = null;
      }
      if (pattern !== null && !pattern.test(value)) {
        return `${label(path)} does not match the required pattern`;
      }
    }
  }

  if (typeof value === "number") {
    if (typeof s.minimum === "number" && value < s.minimum) {
      return `${label(path)} must be >= ${s.minimum}`;
    }
    if (typeof s.maximum === "number" && value > s.maximum) {
      return `${label(path)} must be <= ${s.maximum}`;
    }
  }

  if (Array.isArray(value)) {
    if (typeof s.minItems === "number" && value.length < s.minItems) {
      return `${label(path)} must have at least ${s.minItems} items`;
    }
    if (typeof s.maxItems === "number" && value.length > s.maxItems) {
      return `${label(path)} must have at most ${s.maxItems} items`;
    }
    if (s.items !== undefined) {
      for (let i = 0; i < value.length; i += 1) {
        const error = check(s.items, value[i], `${path}[${i}]`);
        if (error !== null) return error;
      }
    }
  }

  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    const object = value as Record<string, unknown>;
    const properties =
      s.properties !== undefined && typeof s.properties === "object" && s.properties !== null
        ? (s.properties as Record<string, unknown>)
        : {};
    if (Array.isArray(s.required)) {
      for (const required of s.required) {
        if (typeof required === "string" && !Object.prototype.hasOwnProperty.call(object, required)) {
          return `missing required argument "${joinPath(path, required)}"`;
        }
      }
    }
    for (const [key, entry] of Object.entries(object)) {
      if (Object.prototype.hasOwnProperty.call(properties, key)) {
        const error = check(properties[key], entry, joinPath(path, key));
        if (error !== null) return error;
      } else if (s.additionalProperties === false) {
        return `unexpected argument "${joinPath(path, key)}"`;
      } else if (s.additionalProperties !== undefined && typeof s.additionalProperties === "object") {
        const error = check(s.additionalProperties, entry, joinPath(path, key));
        if (error !== null) return error;
      }
    }
  }

  return null;
}
