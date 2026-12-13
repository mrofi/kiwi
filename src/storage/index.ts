import type { KiwiEnv } from "../config";
import { R2BlobStore } from "./r2";
import { S3BlobStore } from "./s3";
import type { BlobStore } from "./types";

export type { BlobStore, Marker } from "./types";
export { versionPath } from "./types";

let cached: { sig: string; store: BlobStore } | null = null;

const bool = (raw: string | undefined, fallback: boolean) => {
  const v = (raw ?? "").trim().toLowerCase();
  return v === "" ? fallback : v === "true" || v === "1" || v === "yes";
};

/**
 * Picks the backend from STORAGE_BACKEND: "r2" (default, via the BUCKET
 * binding) or "s3" (any S3-compatible service, via the S3_* settings).
 */
export function blobStore(env: KiwiEnv): BlobStore {
  const backend = (env.STORAGE_BACKEND ?? "").trim().toLowerCase() || "r2";

  if (backend === "r2") {
    if (!env.BUCKET) throw new Error("STORAGE_BACKEND is r2 but the BUCKET R2 binding is missing");
    if (cached?.sig !== "r2") cached = { sig: "r2", store: new R2BlobStore(env.BUCKET) };
    return cached.store;
  }

  if (backend === "s3") {
    const region = env.S3_REGION?.trim() || "us-east-1";
    const endpoint = env.S3_ENDPOINT?.trim().replace(/\/+$/, "") || `https://s3.${region}.amazonaws.com`;
    const bucket = env.S3_BUCKET?.trim();
    const accessKeyId = env.S3_ACCESS_KEY_ID?.trim();
    const secretAccessKey = env.S3_SECRET_ACCESS_KEY?.trim();
    if (!bucket || !accessKeyId || !secretAccessKey) {
      throw new Error("STORAGE_BACKEND is s3 but S3_BUCKET, S3_ACCESS_KEY_ID or S3_SECRET_ACCESS_KEY is not set");
    }
    const forcePathStyle = bool(env.S3_FORCE_PATH_STYLE, !!env.S3_ENDPOINT?.trim());
    const sessionToken = env.S3_SESSION_TOKEN?.trim() || undefined;
    const sig = JSON.stringify([endpoint, bucket, region, accessKeyId, secretAccessKey, sessionToken, forcePathStyle]);
    if (cached?.sig !== sig) {
      cached = {
        sig,
        store: new S3BlobStore({ endpoint, bucket, region, accessKeyId, secretAccessKey, sessionToken, forcePathStyle }),
      };
    }
    return cached.store;
  }

  throw new Error(`unknown STORAGE_BACKEND "${backend}": expected r2 or s3`);
}
