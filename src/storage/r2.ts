import { type BlobStore, type Marker, type MarkerPage, markerDir, splitKey } from "./types";

const markerPath = (fullKey: string) => {
  const { ns, key } = splitKey(fullKey);
  return markerDir(ns) + key;
};

/**
 * R2 through its Worker binding. Markers are empty objects at kv/<key>
 * carrying the version, size and time as custom metadata, which R2's list
 * returns, so listing needs no extra reads.
 */
export class R2BlobStore implements BlobStore {
  constructor(private bucket: R2Bucket) {}

  async putBlob(path: string, body: ArrayBuffer) {
    const obj = await this.bucket.put(path, body);
    if (!obj) throw new Error("r2 put returned no object"); // only conditional puts do that
    return { etag: obj.etag };
  }

  async getBlob(path: string) {
    const obj = await this.bucket.get(path);
    return obj ? obj.arrayBuffer() : null;
  }

  async putBlobStream(path: string, body: ReadableStream<Uint8Array>, _length: number) {
    const obj = await this.bucket.put(path, body);
    if (!obj) throw new Error("r2 put returned no object");
    return { etag: obj.etag };
  }

  async getBlobStream(path: string) {
    const obj = await this.bucket.get(path);
    return obj ? (obj.body as ReadableStream<Uint8Array>) : null;
  }

  async deleteBlobs(paths: string[]) {
    for (let i = 0; i < paths.length; i += 1000) await this.bucket.delete(paths.slice(i, i + 1000));
  }

  async putMarker(m: Marker) {
    await this.bucket.put(markerPath(m.key), new Uint8Array(0), {
      customMetadata: { versionId: m.versionId, size: String(m.size), updatedAt: String(m.updatedAt) },
    });
  }

  async deleteMarker(key: string) {
    await this.bucket.delete(markerPath(key));
  }

  async listPrefixes(prefix: string, page: { cursor?: string; startAfter?: string }, limit: number) {
    const res = await this.bucket.list({ prefix, delimiter: "/", cursor: page.cursor, startAfter: page.startAfter, limit });
    return { prefixes: res.delimitedPrefixes, cursor: res.truncated ? res.cursor : null };
  }

  async listPaths(prefix: string, cursor: string | undefined, limit: number) {
    const res = await this.bucket.list({ prefix, cursor, limit });
    return { paths: res.objects.map((o) => o.key), cursor: res.truncated ? res.cursor : null };
  }

  async listMarkers(prefix: string, cursor: string | undefined, limit: number, ns = ""): Promise<MarkerPage> {
    const dir = markerDir(ns);
    const page = await this.bucket.list({ prefix: dir + prefix, cursor, limit, include: ["customMetadata"] });
    return {
      markers: page.objects.map((o) => ({
        key: o.key.slice(dir.length),
        versionId: o.customMetadata?.versionId ?? "",
        size: Number(o.customMetadata?.size ?? 0),
        updatedAt: Number(o.customMetadata?.updatedAt) || o.uploaded.getTime(),
      })),
      cursor: page.truncated ? page.cursor : null,
    };
  }

  async ping() {
    await this.bucket.head("kiwi-readyz-probe");
  }
}
