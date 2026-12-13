/** Well under R2's 1024-byte key limit, leaving room for the prefixes. */
export const MAX_KEY_LENGTH = 512;

const encoder = new TextEncoder();

/** Returns an error message, or null when the key is acceptable. */
export function validateKey(key: string): string | null {
  if (key === "") return "key must not be empty";
  if (key.includes("/")) return "key must not contain '/'";
  if (encoder.encode(key).byteLength > MAX_KEY_LENGTH) return "key exceeds maximum length";
  return null;
}
