/**
 * A full key names one Durable Object and one set of objects in the bucket:
 *   "<key>"       the shared namespace (AUTH_TOKEN, anonymous)
 *   "<ns>/<key>"  an API key owner's own (ns = the owner)
 * Keys never contain '/', so the first '/' splits them unambiguously.
 */
export function splitKey(full: string): { ns: string; key: string } {
  const i = full.indexOf("/");
  return i < 0 ? { ns: "", key: full } : { ns: full.slice(0, i), key: full.slice(i + 1) };
}
export const joinKey = (ns: string, key: string) => (ns ? `${ns}/${key}` : key);
/** Top-level folder of a namespace in the bucket: "" or "<ns>/". */
export const nsDir = (ns: string) => (ns ? `${ns}/` : "");
/** Where a namespace's listing markers live. */
export const markerDir = (ns: string) => `${nsDir(ns)}kv/`;

/**
 * Where Kiwi keeps bytes. The Durable Object's SQLite stays the source of
 * truth for which version is current; a BlobStore only holds:
 *   - immutable version blobs, under ver/<key>/<versionId>
 *   - one listing marker per live key, so GET /kv?prefix= is a single list call
 * Keys never contain '/', so these paths are unambiguous.
 */
export interface Marker {
  key: string;
  versionId: string;
  size: number;
  updatedAt: number; // epoch ms
}

export interface MarkerPage {
  markers: Marker[];
  /** Pass back to get the next page; null when this was the last one. */
  cursor: string | null;
}

export interface BlobStore {
  /** Largest single object this backend can be sent, in stored bytes; undefined = no known limit. */
  maxPutSize?: number;

  /** Stores a version's bytes; returns the backend's etag for them. */
  putBlob(path: string, body: ArrayBuffer): Promise<{ etag: string }>;
  /** null when the blob does not exist. */
  getBlob(path: string): Promise<ArrayBuffer | null>;
  /**
   * Stores a stream of exactly `length` bytes without buffering it. The
   * stream must come from a FixedLengthStream: S3 and R2 both need the
   * length up front.
   */
  putBlobStream(path: string, body: ReadableStream<Uint8Array>, length: number): Promise<{ etag: string }>;
  /** The blob's bytes as a stream; null when it does not exist. */
  getBlobStream(path: string): Promise<ReadableStream<Uint8Array> | null>;
  /** Deleting a missing blob is not an error. */
  deleteBlobs(paths: string[]): Promise<void>;

  /** Records that a (full) key is live at this version, replacing any older marker. */
  putMarker(marker: Marker): Promise<void>;
  /** Removes a (full) key from listings. */
  deleteMarker(key: string): Promise<void>;
  /**
   * Live keys of one namespace starting with prefix, sorted, at most limit
   * (≤1000) per page. Returned keys are without the namespace.
   */
  listMarkers(prefix: string, cursor: string | undefined, limit: number, ns?: string): Promise<MarkerPage>;

  /**
   * The "folders" directly under `prefix` (names ending in '/'), sorted, one
   * page at a time. Starts after `startAfter` when given.
   */
  listPrefixes(
    prefix: string,
    page: { cursor?: string; startAfter?: string },
    limit: number,
  ): Promise<{ prefixes: string[]; cursor: string | null }>;

  /**
   * Object paths starting with `prefix` (at any depth), sorted, one page at
   * a time. For callers that keep their own files in the bucket.
   */
  listPaths(prefix: string, cursor: string | undefined, limit: number): Promise<{ paths: string[]; cursor: string | null }>;

  /** Throws when the backend cannot be reached or refuses our credentials. */
  ping(): Promise<void>;
}

export const VERSION_PREFIX = "ver/";

/**
 * Where a version's bytes live. Re-encryption writes a new object and bumps
 * the generation, so a row never points at bytes it can't decrypt, even if
 * the re-encryption stops halfway.
 */
export function versionPath(fullKey: string, versionId: string, gen = 0): string {
  const { ns, key } = splitKey(fullKey);
  return `${nsDir(ns)}${VERSION_PREFIX}${key}/${versionId}${gen > 0 ? `.g${gen}` : ""}`;
}

/** Version ids start with 12 hex digits of epoch milliseconds (see ids.ts). */
export const versionTime = (versionId: string) => parseInt(versionId.slice(0, 12), 16) || 0;
