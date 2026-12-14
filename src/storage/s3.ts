import { AwsClient } from "aws4fetch";
import { type BlobStore, type Marker, type MarkerPage, markerDir, splitKey, versionTime } from "./types";

export interface S3Config {
  /** e.g. https://s3.us-east-1.amazonaws.com, https://sgp1.digitaloceanspaces.com, http://localhost:9000 */
  endpoint: string;
  bucket: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  /** endpoint/bucket/key instead of bucket.endpoint/key; most non-AWS providers want this. */
  forcePathStyle: boolean;
}

/** Workers allow 6 simultaneous outgoing connections per request. */
const PARALLEL = 6;

/** RFC 3986 encoding, the form SigV4 signs: encodeURIComponent leaves !'()* alone. */
const enc = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
const encPath = (p: string) => p.split("/").map(enc).join("/");

function xmlText(s: string): string {
  return s
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

const tag = (xml: string, name: string) => {
  const m = xml.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`));
  return m ? xmlText(m[1]) : null;
};

/** A key's marker folder: [<ns>/]kv/<key>/. */
const markerFolder = (fullKey: string) => {
  const { ns, key } = splitKey(fullKey);
  return `${markerDir(ns)}${key}/`;
};

/** Marker object name: [<ns>/]kv/<key>/<versionId>.<size>. S3 listings carry no custom metadata, so the name does. */
const markerPath = (m: Marker) => `${markerFolder(m.key)}${m.versionId}.${m.size}`;

/** Parses a marker path from the listing of one namespace's marker folder `dir`. */
function parseMarker(path: string, dir: string): Marker | null {
  const rest = path.slice(dir.length);
  const slash = rest.lastIndexOf("/");
  if (slash <= 0) return null;
  const [versionId, size] = rest.slice(slash + 1).split(".");
  if (!versionId) return null;
  return { key: rest.slice(0, slash), versionId, size: Number(size) || 0, updatedAt: versionTime(versionId) };
}

/**
 * Any S3-compatible service over its HTTP API, signed with SigV4: AWS S3,
 * DigitalOcean Spaces, MinIO, IDrive e2, Backblaze B2, Wasabi, R2's own S3 API…
 * Bodies are sent as UNSIGNED-PAYLOAD (over HTTPS), so large values cost no
 * CPU for hashing.
 */
export class S3BlobStore implements BlobStore {
  /**
   * Cloudflare caps the body of an outgoing request from a Durable Object
   * at 100 MiB. Encryption adds a little, so a 100 MiB value can exceed it.
   */
  maxPutSize = 100 * 1024 * 1024;
  private aws: AwsClient;
  private base: string;

  constructor(cfg: S3Config) {
    this.aws = new AwsClient({
      accessKeyId: cfg.accessKeyId,
      secretAccessKey: cfg.secretAccessKey,
      sessionToken: cfg.sessionToken,
      service: "s3",
      region: cfg.region,
    });
    const url = new URL(cfg.endpoint);
    const origin = cfg.forcePathStyle ? url.origin : `${url.protocol}//${cfg.bucket}.${url.host}`;
    this.base = cfg.forcePathStyle ? `${origin}/${enc(cfg.bucket)}` : origin;
  }

  private async send(method: string, path: string, opts: { query?: Record<string, string>; body?: BodyInit } = {}) {
    const qs = opts.query
      ? "?" + Object.entries(opts.query).map(([k, v]) => (v === "" ? enc(k) : `${enc(k)}=${enc(v)}`)).join("&")
      : "";
    const req = await this.aws.sign(`${this.base}/${encPath(path)}${qs}`, {
      method,
      body: opts.body,
      headers: { "X-Amz-Content-Sha256": "UNSIGNED-PAYLOAD" },
    });
    return fetch(req);
  }

  private async fail(op: string, res: Response): Promise<never> {
    const body = (await res.text().catch(() => "")).slice(0, 300);
    throw new Error(`s3 ${op} failed: ${res.status} ${tag(body, "Code") ?? ""} ${tag(body, "Message") ?? ""}`.trim());
  }

  async putBlob(path: string, body: ArrayBuffer) {
    const res = await this.send("PUT", path, { body });
    if (!res.ok) return this.fail("put", res);
    await res.body?.cancel();
    return { etag: (res.headers.get("ETag") ?? "").replace(/"/g, "") };
  }

  async getBlob(path: string) {
    const res = await this.send("GET", path);
    if (res.status === 404) {
      await res.body?.cancel();
      return null;
    }
    if (!res.ok) return this.fail("get", res);
    return res.arrayBuffer();
  }

  async putBlobStream(path: string, body: ReadableStream<Uint8Array>, _length: number) {
    // A FixedLengthStream body makes the request carry Content-Length;
    // S3 refuses chunked uploads (411 MissingContentLength).
    const res = await this.send("PUT", path, { body });
    if (!res.ok) return this.fail("put", res);
    await res.body?.cancel();
    return { etag: (res.headers.get("ETag") ?? "").replace(/"/g, "") };
  }

  async getBlobStream(path: string) {
    const res = await this.send("GET", path);
    if (res.status === 404) {
      await res.body?.cancel();
      return null;
    }
    if (!res.ok) return this.fail("get", res);
    return res.body;
  }

  async deleteBlobs(paths: string[]) {
    // One DELETE each: multi-object delete needs Content-MD5, which not every provider waives.
    for (let i = 0; i < paths.length; i += PARALLEL) {
      await Promise.all(
        paths.slice(i, i + PARALLEL).map(async (p) => {
          const res = await this.send("DELETE", p);
          if (!res.ok && res.status !== 404) return this.fail("delete", res);
          await res.body?.cancel();
        }),
      );
    }
  }

  private async list(prefix: string, cursor: string | undefined, limit: number, delimiter?: string, startAfter?: string) {
    const query: Record<string, string> = { "list-type": "2", prefix, "max-keys": String(limit) };
    if (cursor) query["continuation-token"] = cursor;
    if (delimiter) query.delimiter = delimiter;
    if (startAfter) query["start-after"] = startAfter;
    const res = await this.send("GET", "", { query });
    if (!res.ok) return this.fail("list", res);
    const xml = await res.text();
    const paths = (xml.match(/<Contents>[\s\S]*?<\/Contents>/g) ?? []).map((c) => tag(c, "Key") ?? "");
    const prefixes = (xml.match(/<CommonPrefixes>[\s\S]*?<\/CommonPrefixes>/g) ?? []).map((c) => tag(c, "Prefix") ?? "");
    const truncated = tag(xml, "IsTruncated") === "true";
    return { paths, prefixes, next: truncated ? tag(xml, "NextContinuationToken") : null };
  }

  /** All marker objects of one key: normally one, two for a moment while it is replaced. */
  private async markersOf(key: string): Promise<string[]> {
    return (await this.list(markerFolder(key), undefined, 1000)).paths;
  }

  async putMarker(m: Marker) {
    const path = markerPath(m);
    const res = await this.send("PUT", path, { body: new Uint8Array(0) });
    if (!res.ok) return this.fail("put marker", res);
    await res.body?.cancel();
    // Listing the key's markers (rather than deleting only the previous one)
    // also sweeps up any left behind by an earlier failed write.
    await this.deleteBlobs((await this.markersOf(m.key)).filter((p) => p !== path));
  }

  async deleteMarker(key: string) {
    await this.deleteBlobs(await this.markersOf(key));
  }

  async listPrefixes(prefix: string, page: { cursor?: string; startAfter?: string }, limit: number) {
    const { prefixes, next } = await this.list(prefix, page.cursor, limit, "/", page.startAfter);
    return { prefixes, cursor: next };
  }

  async listPaths(prefix: string, cursor: string | undefined, limit: number) {
    const { paths, next } = await this.list(prefix, cursor, limit);
    return { paths, cursor: next };
  }

  async listMarkers(prefix: string, cursor: string | undefined, limit: number, ns = ""): Promise<MarkerPage> {
    const dir = markerDir(ns);
    const { paths, next } = await this.list(dir + prefix, cursor, limit);
    // A key briefly has two markers while one replaces the other: keep the newest.
    const byKey = new Map<string, Marker>();
    for (const p of paths) {
      const m = parseMarker(p, dir);
      if (!m) continue;
      const seen = byKey.get(m.key);
      if (!seen || m.versionId > seen.versionId) byKey.set(m.key, m);
    }
    return { markers: [...byKey.values()], cursor: next };
  }

  async ping() {
    const res = await this.send("HEAD", "");
    await res.body?.cancel();
    if (!res.ok) throw new Error(`s3 head bucket failed: ${res.status}`);
  }
}
