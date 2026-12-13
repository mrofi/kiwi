# 🥝 Kiwi

**Key-value In Workers, Instantly.** A versioned key-value store that runs
on Cloudflare: one Worker, one Durable Object class, and one bucket,
either R2 or any S3-compatible service. There are no servers, peers or cluster.

Kiwi is the Cloudflare-native sibling of
[`kv-store`](https://github.com/mrofi/kv-store) (Go, S3-backed). It speaks
the same HTTP API with the same headers and JSON field names, so a client
can switch between them. It also stores encrypted values in the same
AES-256-GCM layout.

## How it works

```
client ──► Worker (router, auth, size limits)
              │  getByName(key)
              ▼
           KeyObject  ← one Durable Object per key
           ├─ SQLite: version index (source of truth for "what's current")
           ├─ memory: latest value (hot cache, never stale)
           └─ R2 / S3: ver/<key>/<versionId>  immutable version bytes
                      kv/<key>                empty marker, only while live (for listing)
```

Every request for a key is routed to that key's Durable Object, so:

- **The cache is never stale.** Nothing else can write the key, so the Go
  version's freshness check, `CACHE_TTL` window and `X-Stale` header are
  not needed.
- **Writes are strictly serialized per key.** This closes the Go version's
  documented same-key concurrent-write race, and makes compare-and-swap
  (`If-Match`) safe.
- **Peer cache warming is not needed.** Cloudflare routes requests to the
  object, so the Go version's `/internal/*` endpoints are not needed either.

## Features

- **Versioned writes.** Each `PUT` creates a new version. `DELETE` leaves a
  delete marker, the way S3 versioning does, and older versions stay
  readable by id.
- **Version cap** (`MAX_VERSIONS`). Older versions and their blobs are
  pruned on each write.
- **Cleanup of deleted keys** (`DELETED_KEY_RETENTION_DAYS`). A deleted
  key's history stays readable for 30 days by default. After that, an alarm
  purges its blobs and its Durable Object storage.
- **Compare-and-swap.** `If-Match: <versionId>` updates the key only if
  that version is still current. `If-None-Match: *` creates the key only
  if it does not exist. Either one fails with `412` when its condition
  isn't met.
- **Conditional GET.** A `GET` with `If-None-Match: "<versionId>"` returns
  `304` when that version is still current.
- **Prefix listing with a cursor.** `GET /kv?prefix=…&cursor=…&limit=…`
  makes one storage list call per page.
- **Swappable storage** (`STORAGE_BACKEND`). R2 through its binding (the
  default), or any S3-compatible service: AWS S3, DigitalOcean Spaces,
  MinIO, IDrive e2, Backblaze B2, Wasabi, and others. See
  [Storage backends](#storage-backends).
- **Optional encryption at rest** (`ENCRYPTION_KEY`). Values are encrypted
  with AES-256-GCM, stored as `nonce‖ciphertext‖tag`. This is
  byte-compatible with the Go `EncryptedS3Store`.
- **Optional bearer auth** (`AUTH_TOKEN`) on `/kv` routes. The token is
  compared in constant time.
- **Content-Type is kept.** The `Content-Type` sent with a `PUT` is
  returned on `GET`.

## API

| Method | Path | Purpose |
|---|---|---|
| `PUT` | `/kv/{key}` | Create or update. Accepts `If-Match` and `If-None-Match: *` |
| `GET` | `/kv/{key}` | Get the latest value |
| `GET` | `/kv/{key}?version={id}` | Get a specific historical version |
| `HEAD` | `/kv/{key}` | Get the latest version's headers only |
| `GET` | `/kv/{key}/versions` | Version history, newest first |
| `DELETE` | `/kv/{key}` | Delete. Leaves a delete marker; history stays |
| `GET` | `/kv?prefix=&cursor=&limit=` | List live keys: `{ keys: [{Key, Size, LastModified, VersionID}], cursor }` |
| `GET` | `/healthz` | Liveness |
| `GET` | `/readyz` | Readiness: `200` if the storage backend is reachable, `503` if not |

Responses carry `X-Version-Id`, `X-ETag` (the storage backend's etag for the stored bytes),
`X-Updated-At` and `ETag: "<versionId>"`. A key must not be empty, must not
contain `/`, and must be at most 512 bytes. Percent-encode it in the path.

```bash
curl -X PUT  https://kiwi.example.workers.dev/kv/user_1.name -d 'Alice'
curl         https://kiwi.example.workers.dev/kv/user_1.name
curl -X PUT  https://kiwi.example.workers.dev/kv/user_1.name -H 'If-Match: <versionId>' -d 'New'
curl        'https://kiwi.example.workers.dev/kv?prefix=user_1.'
```

## Configuration

| Name | Kind | Default | Purpose |
|---|---|---|---|
| `MAX_VERSIONS` | var | `10` | Most versions kept per key, delete markers included |
| `MAX_VALUE_SIZE` | var | `10485760` (10 MiB) | Largest `PUT` body allowed, in bytes. Larger bodies get `413` |
| `CACHE_MAX_VALUE_SIZE` | var | `262144` (256 KiB) | Largest value kept in a Durable Object's memory. Bigger values are always read from storage |
| `DELETED_KEY_RETENTION_DAYS` | var | `30` | Days a deleted key keeps its history before it is purged. `never` keeps it forever |
| `LOCATION_HINT` | var | *(empty)* | Region where a key's Durable Object is created on first use: `wnam`, `enam`, `sam`, `weur`, `eeur`, `apac`, `apac-ne`, `apac-se`, `oc`, `afr` or `me`. Empty means near the first request. Unknown values are logged and ignored |
| `AUTH_TOKEN` | secret | *(unset)* | Bearer token required on `/kv` routes. Unset means no auth |
| `ENCRYPTION_KEY` | secret | *(unset)* | Base64-encoded 32-byte key (`openssl rand -base64 32`) |

## Storage backends

`STORAGE_BACKEND=r2` (the default) uses the `BUCKET` binding.
`STORAGE_BACKEND=s3` talks to any S3-compatible service over its HTTP API
with SigV4 signing. The body is sent unsigned over HTTPS, so large values
cost no CPU to hash.

| Setting | Kind | Default | Purpose |
|---|---|---|---|
| `S3_ENDPOINT` | var | AWS in `S3_REGION` | Service URL |
| `S3_BUCKET` | var | — | Bucket name (required) |
| `S3_REGION` | var | `us-east-1` | Signing region |
| `S3_FORCE_PATH_STYLE` | var | `true` if `S3_ENDPOINT` is set | Use `endpoint/bucket/key` rather than `bucket.endpoint/key` |
| `S3_ACCESS_KEY_ID` / `S3_SECRET_ACCESS_KEY` | secret | — | Credentials (required) |
| `S3_SESSION_TOKEN` | secret | *(unset)* | For temporary credentials |

| Provider | `S3_ENDPOINT` | `S3_REGION` |
|---|---|---|
| AWS S3 | *(leave empty)* | your bucket's region, e.g. `ap-southeast-1` |
| DigitalOcean Spaces | `https://<region>.digitaloceanspaces.com` | `us-east-1` (Spaces accepts it for signing) |
| IDrive e2 | the endpoint shown in the e2 console | the region shown with it |
| MinIO | `http://<host>:9000` | `us-east-1` |
| Backblaze B2 | `https://s3.<region>.backblazeb2.com` | e.g. `us-west-004` |
| R2 through its S3 API | `https://<account_id>.r2.cloudflarestorage.com` | `auto` |

How the S3 backend differs from R2:

- **Markers carry their metadata in their names.** S3 listings return no
  custom metadata, so a live key's marker is `kv/<key>/<versionId>.<size>`.
  Each write puts the new marker, lists that key's markers, and deletes the
  old ones.
- **One write is more storage operations.** On S3 a `PUT` is 2 PUTs, 1
  LIST and 1 DELETE; on R2 it is 2 PUTs. That's free on IDrive e2, which
  doesn't charge for operations, and costs fractions of a cent per
  thousand writes on AWS.
- **Listing order differs slightly.** When one key is a prefix of another
  and the next character sorts below `/` (for example `.` or `-`), the
  longer key is listed first: `user_1.notes` comes before `user_1`. Paging
  with the cursor still returns every key exactly once.
- **Distance adds latency.** A key's Durable Object calls the service from
  its own data centre, so pick a bucket region near `LOCATION_HINT`.
- **Switching backends doesn't move data.** Kiwi keeps its version list in
  Durable Objects, but the bytes stay in the old bucket. Copy `ver/` across
  before switching. The `kv/` markers are rebuilt on each key's next write.

## Deploy

```bash
pnpm install
npx wrangler r2 bucket create kiwi
npx wrangler secret put AUTH_TOKEN        # recommended: a Workers URL is public
npx wrangler secret put ENCRYPTION_KEY    # optional
pnpm run deploy
```

## Develop

```bash
pnpm dev          # local worker with simulated R2 and Durable Objects
pnpm test         # vitest in workerd; a second project runs with auth + encryption on
pnpm test:s3      # the API and storage tests against a throwaway MinIO container
pnpm typecheck
```

## Trade-offs and edge cases

- **Location.** Each key's Durable Object lives in one data centre, chosen
  when the key is first used: near that first request, or in the
  `LOCATION_HINT` region if one is set. It never moves after that, so
  changing `LOCATION_HINT` affects only keys created afterwards, and keys
  purged and created again. Reads from far away pay the round trip. In
  exchange, every read is strongly consistent and there is no stale
  window.
- **Per-key throughput.** One Durable Object handles roughly 1k requests
  per second. Spread hot traffic across several keys rather than one.
- **Listing can briefly lag a write.** The write is committed once the
  Durable Object's SQLite row exists. The marker that listing reads is
  updated right after that, as best-effort housekeeping. If the marker
  update fails, it is logged and corrected by the next write to the key.
  `GET` is never affected.
- **SQLite usage on the free plan.** Measured with SQLite's own row
  counters: a write is 1 row written, and 2 when it also prunes an old
  version. A key's first write costs up to 3 rows, because it also creates
  the table. A delete is about 3 rows: the marker, the key name and the
  alarm. A key takes about 8 KB of SQLite storage, and a read of a missing
  key writes nothing. The free plan's 100,000 rows written a day allows
  about 50,000 writes a day, and its 5 GB holds about 600,000 keys.
  Purging deleted keys returns their space.
- **Changing or removing `ENCRYPTION_KEY`** makes the existing values
  unreadable, as it does in the Go version.
