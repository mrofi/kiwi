import { env } from "cloudflare:workers";
import type { KiwiEnv } from "../src/config";
import { blobStore } from "../src/storage";

/** Reads a stored object straight from a profile's backend (default: the default profile). */
export const rawBlob = (path: string, profile = "default") =>
  blobStore(env as unknown as KiwiEnv, profile).getBlob(path);

/** Waits until a key's queued writes and their housekeeping (marker, pruning) have finished. */
export const settle = (...keys: string[]) =>
  Promise.all(keys.map((k) => (env as unknown as KiwiEnv).KEYS.getByName(k).settle()));
