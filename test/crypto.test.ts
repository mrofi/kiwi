import { describe, expect, it } from "vitest";
import { decrypt, encrypt, importKey } from "../src/crypto";

const KEY = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8="; // bytes 0..31
const b64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0)).buffer;

describe("crypto", () => {
  it("round-trips", async () => {
    const key = await importKey(KEY);
    const ct = await encrypt(key, new TextEncoder().encode("secret").buffer);
    expect(new TextDecoder().decode(await decrypt(key, ct))).toBe("secret");
  });

  it("reads what the Go kv-store's EncryptedS3Store wrote", async () => {
    const fromGo = b64("/oU4lPRL7qXC8dlCPBaPxx3+ihxSK+OeBafqrKOXhlaV3WOEbs8eQew=");
    const key = await importKey(KEY);
    expect(new TextDecoder().decode(await decrypt(key, fromGo))).toBe("hello from go");
  });

  it("rejects keys that are not 32 bytes", () => {
    expect(() => importKey(btoa("short"))).toThrow(/32 bytes/);
  });
});
