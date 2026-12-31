import { randomBytes } from "node:crypto";

/** Short unique id with an optional prefix, e.g. newId("e") -> "e_ab12Cd34Ef56". */
export function newId(prefix = ""): string {
  const token = randomBytes(9).toString("base64url");
  return prefix === "" ? token : `${prefix}_${token}`;
}

/** Random URL-safe token (default 32 bytes) for generated secrets. */
export function randomBytesBase64(bytes = 32): string {
  return randomBytes(bytes).toString("base64url");
}
