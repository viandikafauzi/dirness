import { randomBytes } from "node:crypto";

/** Short unique id with an optional prefix, e.g. newId("e") -> "e_ab12Cd34Ef56". */
export function newId(prefix = ""): string {
  const token = randomBytes(9).toString("base64url");
  return prefix === "" ? token : `${prefix}_${token}`;
}
