import { env } from "cloudflare:workers";
import type { KiwiEnv } from "../src/config";
import { blobStore } from "../src/storage";

/** Reads a stored object straight from whichever backend this test project uses. */
export const rawBlob = (path: string) => blobStore(env as unknown as KiwiEnv).getBlob(path);
