# 🥝 Kiwi

[![CI](https://github.com/mrofi/kiwi/actions/workflows/ci.yml/badge.svg)](https://github.com/mrofi/kiwi/actions/workflows/ci.yml)

**Key-value In Workers, Instantly.** A versioned key-value store that runs
on Cloudflare: one Worker, one Durable Object class, and one bucket,
either R2 or any S3-compatible service. There are no servers, peers or cluster.

Kiwi is the Cloudflare-native sibling of
[`kv-store`](https://github.com/mrofi/kv-store) (Go, S3-backed). It speaks
the same HTTP API with the same headers and JSON field names, so a client
can switch between them. It also stores encrypted values in the same
AES-256-GCM layout.

> [!NOTE]
> **Status: early.** CI runs the test suite in Cloudflare's local runtime
> against simulated R2 and a real S3-compatible server (Versity Gateway).
> Kiwi has run on Cloudflare with IDrive e2 storage, tested with values from
> 1 KiB to 100 MiB, encrypted and not. It hasn't yet run on R2, AWS S3 or
> other providers, or under sustained load. Try it on non-critical data
> first.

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
- **Regions** (`STORAGE_PROFILES`, `STORAGE_ROUTES`). A new key is homed
  in a region chosen by its prefix or the sender's country, for example
  Indonesia on AWS Jakarta and everything else on R2. Its Durable Object is
  created there and its bytes stay in that region's bucket. See
  [Regions](#regions).
- **Large values stream** (`STREAM_THRESHOLD`, `MAX_VALUE_SIZE`). Values
  over 256 KiB flow from the client through the Durable Object to storage,
  and back, without being held in memory. The Worker spends almost no CPU
  on them, and they can go up to 100 MB by default, past the 32 MiB limit
  of Workers RPC. See [Large values](#large-values).
- **Optional encryption at rest** (`ENCRYPTION_KEY`). Values up to
  `STREAM_THRESHOLD` are encrypted with AES-256-GCM, stored as `nonce‖ciphertext‖tag`. This is
  byte-compatible with the Go `EncryptedS3Store`. Streamed values use a
  chunked AES-256-GCM format, so they can be encrypted without being
  buffered.
- **Bearer auth, required by default** (`AUTH_TOKEN`). Workers URLs are
  public, so without a token `/kv` answers `503` until you set
  `AUTH_TOKEN` (or explicitly opt out with `ALLOW_ANONYMOUS=true`). The
  token is compared in constant time.
- **Content-Type is kept.** The `Content-Type` sent with a `PUT` is
  returned on `GET`.

## API

| Method | Path | Purpose |
|---|---|---|
| `PUT` | `/kv/{key}` | Create or update. Accepts `If-Match` and `If-None-Match: *`. Values over `STREAM_THRESHOLD` need `Content-Length`; without it the answer is `411` |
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
AUTH="Authorization: Bearer $KIWI_TOKEN"
curl -H "$AUTH" -X PUT  https://kiwi.example.workers.dev/kv/user_1.name -d 'Alice'
curl -H "$AUTH"         https://kiwi.example.workers.dev/kv/user_1.name
curl -H "$AUTH" -X PUT  https://kiwi.example.workers.dev/kv/user_1.name -H 'If-Match: <versionId>' -d 'New'
curl -H "$AUTH"        'https://kiwi.example.workers.dev/kv?prefix=user_1.'
```

## Configuration

| Name | Kind | Default | Purpose |
|---|---|---|---|
| `MAX_VERSIONS` | var | `10` | Most versions kept per key, delete markers included |
| `MAX_VALUE_SIZE` | var | `104857600` (100 MB) | Largest value allowed, in bytes. Larger bodies get `413`. Your Cloudflare plan's request-body limit also applies (100 MB on Free and Pro) |
| `STREAM_THRESHOLD` | var | `262144` (256 KiB) | Values larger than this stream instead of being buffered. At most 31 MiB. Measured in production, a buffered 1 MiB write used 8 ms of Worker CPU, close to the free plan's 10 ms, while a streamed value of any size used 1–5 ms |
| `CACHE_MAX_VALUE_SIZE` | var | `262144` (256 KiB) | Largest value kept in a Durable Object's memory. Bigger values are always read from storage. Capped at `STREAM_THRESHOLD` |
| `DELETED_KEY_RETENTION_DAYS` | var | `30` | Days a deleted key keeps its history before it is purged. `never` keeps it forever |
| `LOCATION_HINT` | var | *(empty)* | Region where a key's Durable Object is created on first use: `wnam`, `enam`, `sam`, `weur`, `eeur`, `apac`, `apac-ne`, `apac-se`, `oc`, `afr` or `me`. Empty means near the first request. Unknown values are logged and ignored |
| `AUTH_TOKEN` | secret | *(unset)* | Bearer token required on `/kv` routes. If unset, `/kv` answers `503` |
| `ALLOW_ANONYMOUS` | var | `false` | `true` serves `/kv` without a token when `AUTH_TOKEN` is unset. Only for private networks or throwaway use |
| `ENCRYPTION_KEY` | secret | *(unset)* | Base64-encoded 32-byte key (`openssl rand -base64 32`) |

## Large values

A `PUT` whose `Content-Length` is over `STREAM_THRESHOLD` (256 KiB by default)
is never buffered. The Worker passes the request body to the key's Durable
Object as a stream, and the object pipes it to R2 or S3 at a fixed length.
A `GET` of such a version streams back the same way, with its
`Content-Length`.

- **Little Worker CPU.** Streaming is done natively rather than in
  JavaScript, so value size shouldn't be limited by the free plan's 10 ms
  of CPU per request. This hasn't yet been measured in production.
- **Past the RPC limit.** A buffered value crosses one Workers RPC call,
  which is capped at 32 MiB. Streams aren't subject to that cap, so the
  limit becomes `MAX_VALUE_SIZE` and your plan's request-body size.
- **`Content-Length` is required.** S3 and R2 need the length before an
  upload starts. A body over the threshold sent without one (chunked
  transfer) gets `411 Length Required`. Small bodies without a length are
  still buffered as before.
- **Not cached.** Streamed values are never held in the Durable Object's
  memory, so every read of one goes to storage.
- **S3 backends take at most 100 MiB per object.** Cloudflare caps the body
  of a request sent from a Durable Object at 100 MiB. With encryption the
  stored object is slightly larger than the value, so the largest value is
  104,831,972 bytes. Kiwi checks this before reading the upload and answers
  `413` with the limit. R2 is written through its binding, which has no
  such cap.
- **Streaming errors can't change the status code.** A `GET` that fails
  partway, for example on a tampered encrypted chunk, has already sent
  `200`. The connection is cut, and the client sees a short read rather
  than an error status.

### Chunked encryption

With `ENCRYPTION_KEY` set, streamed values are stored in this format
(`src/stream-crypto.ts`):

```
header  = version(1) ‖ chunkSize(4) ‖ salt(16) ‖ noncePrefix(7)          28 bytes
chunk i = AES-256-GCM(objectKey, nonce = noncePrefix ‖ i(4) ‖ last(1),
                      64 KiB of plaintext, aad = header)                 +16-byte tag each
objectKey = HKDF-SHA256(ENCRYPTION_KEY, salt, "kiwi stream v1")
```

- **Each object gets its own key** from a random salt, so nonces can't
  repeat across objects.
- **Chunks can't be swapped, dropped or cut off.** The chunk counter and
  the last-chunk flag in each nonce make decryption fail if they are.
- **The header can't be changed.** It is authenticated with every chunk.
- **Overhead is about 0.02%:** 28 bytes plus 16 bytes per 64 KiB. The
  stored size is known in advance, which streaming to S3 and R2 needs.
- **Each version records its format.** Its row says `plain`, `gcm` or
  `gcm-stream`, so reads never guess.
- **Not readable by the Go kv-store.** Values written by the buffered
  path keep the Go-compatible format; the Go version has no reader for
  the chunked one.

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

## Regions

Named storage profiles plus routing rules. A key gets its home profile on
its **first write**:

1. The Worker takes the first route in `STORAGE_ROUTES` whose conditions
   all match. A condition is the key's prefix, the sender's country
   (`request.cf.country`) or the sender's continent. If none match, it uses
   `default`.
2. The key's Durable Object is created with that profile's `locationHint`,
   and the version bytes go to that profile's bucket.
3. The profile name is stored with every version. Later writes and reads
   use the same bucket, wherever they come from. A purged key picks its
   home again on its next first write.

```jsonc
"vars": {
  "STORAGE_PROFILES": {
    "default": { "backend": "r2", "binding": "BUCKET" },
    "id": { "backend": "s3", "region": "ap-southeast-3", "bucket": "kiwi-id", "locationHint": "apac-se" }
  },
  "STORAGE_ROUTES": [
    { "keyPrefix": "id:", "profile": "id" },
    { "country": ["ID"], "profile": "id" }
  ]
}
```

```bash
npx wrangler secret put S3_ID_ACCESS_KEY_ID
npx wrangler secret put S3_ID_SECRET_ACCESS_KEY
```

| Profile field | Applies to | Purpose |
|---|---|---|
| `backend` | all | `r2` or `s3` |
| `binding` | r2 | R2 binding name (default `BUCKET`). Add each one to `r2_buckets` |
| `endpoint`, `bucket`, `region`, `forcePathStyle` | s3 | As in the [S3 settings](#storage-backends). An empty `endpoint` means AWS in `region` |
| `locationHint` | all | Where keys homed here create their Durable Object |

Secrets for an S3 profile are `S3_<PROFILE>_ACCESS_KEY_ID` and
`S3_<PROFILE>_SECRET_ACCESS_KEY` (and optionally `S3_<PROFILE>_SESSION_TOKEN`).
If those aren't set, Kiwi falls back to the unprefixed `S3_*` secrets.
Without `STORAGE_PROFILES`, the single-backend settings above become the
`default` profile.

The behaviour to know about:

- **Listing covers every region.** Listing markers always live in the
  `default` profile, so `GET /kv?prefix=` is still one call. A write to an
  `id` key also writes one marker to `default`.
- **Responses name the bucket.** They carry `X-Storage-Profile`, and
  `/versions` reports each version's `Profile`.
- **Prefer prefix routes.** A key's Durable Object is placed by the
  **first request that reaches it**, even a `GET` for a key that doesn't
  exist yet. Suppose a German user reads `abc` before an Indonesian user
  writes it. The bytes go to Jakarta, as the writer's country says, but
  the object may already sit in Europe. A key prefix gives the same answer
  for every request, so it doesn't have this problem.
- **`/readyz` checks every profile.** One unreachable region marks the
  Worker not ready.
- **Don't rename or remove a profile that still holds keys.** Their stored
  versions name it, and reads of those keys fail until the profile is back.
- **For AWS Jakarta** (`ap-southeast-3`), first enable the region in your
  AWS account, because it is opt-in. The IAM user needs `s3:PutObject`,
  `s3:GetObject`, `s3:DeleteObject` and `s3:ListBucket` on the bucket. AWS
  charges for data transferred out to the internet, Cloudflare included.
  Only reads that miss the Durable Object's memory cache transfer data.

## Cost

Estimates against Cloudflare's published prices as of December 2026 (the
Workers Paid plan, $5/month minimum). They compare three setups:

- **Workers KV** — Cloudflare's own key-value store, accessed from a Worker.
- **Kiwi + R2** — the default setup.
- **Kiwi + S3** — Cloudflare's side only. The S3 provider's own charges
  vary too much to include. On IDrive e2, for example, operations are free
  and storage is a flat monthly fee.

### Price per million operations

A Worker request is charged in every setup ($0.30 per million after the
included 10M), so it's left out here.

| Operation | Workers KV | Kiwi + R2 | Kiwi + S3 (Cloudflare only) |
|---|---|---|---|
| Read | $0.50 (10M/month free) | $0.15: one Durable Object request (1M/month free). Plus $0.36 per million that miss the in-memory cache (10M/month free) | $0.15 |
| Write | $5.00 (1M/month free) | $9.15: 2 R2 writes at $4.50 each (1M/month free) plus $0.15 | $0.15, plus up to 2 SQLite rows at $1.00 per million (50M/month free) |
| Delete | $5.00 | $0.15 (R2 deletes are free) | $0.15 |
| List page | $5.00 | $4.50 | $0 (one call to the S3 provider) |
| Storage per GB-month | $0.50 (1 GB free) | $0.0185 (10 GB free), multiplied by the versions kept | provider's price |
| Per key | — | about 8 KB of SQLite (5 GB free, then $0.20/GB-month) | same |

### Monthly estimates

| Scenario | Writes | Reads | Data | Keys | Workers KV | Kiwi + R2 | Kiwi + S3 (Cloudflare only) |
|---|---|---|---|---|---|---|---|
| Small | 300K | 3M | 1 GB | 100K | **$5.00** | $5.34 | $5.34 |
| Medium | 1M | 10M | 1 GB | 100K | **$5.30** | $11.30 | $6.80 |
| Read-heavy | 1M | 100M | 1 GB | 100K | $77.30 | $51.80 | **$47.30** |
| Write-heavy | 10M | 20M | 10 GB | 1M | $65.50 | $101.38 | **$15.88** |
| Large | 10M | 100M | 100 GB | 1M | $174.50 | $139.04 | **$51.88** |

Assumptions:

- 10% of Kiwi reads miss the Durable Object's memory cache and go to
  storage.
- Each Kiwi write costs 2 SQLite rows, the worst case. It's 1 row when no
  old version is pruned.
- Deletes and list calls aren't included.
- Workers CPU (about $0–2 at these volumes) is about the same for all three
  setups, so it's left out.
- Durable Object duration stays within the included 400,000 GB-s in every
  scenario.
- "Data" is what's stored. For Kiwi that includes kept versions, up to
  `MAX_VERSIONS` × the live data.

How to read these:

- **Workers KV is cheapest when the data is small and writes are rare.** The
  first million writes are included, and Kiwi + R2 pays $4.50 per million R2
  writes after its free million, two per `PUT`.
- **Kiwi wins on reads.** KV charges $0.50 per million reads; Kiwi charges
  $0.15, and the memory cache keeps most reads off storage.
- **Write-heavy and large workloads favour Kiwi + S3.** Its Cloudflare
  side costs only $0.15 per million writes plus SQLite rows, and the 1M
  keys add only about $0.53/month of SQLite storage. Add your provider's
  bill to the figures above.
- **The comparison isn't feature for feature.** KV keeps only the latest
  value, reads can be up to about 60 seconds stale, and it accepts at most
  1 write per second per key. Kiwi is strongly consistent, keeps version
  history and supports compare-and-swap. KV reads, however, are cached in
  every Cloudflare location, while a Kiwi key lives in one place.

### Large (streamed) values

Values over `STREAM_THRESHOLD` (256 KiB) stream rather than being buffered.
Storage operations cost the same as for small values: 2 R2 writes per
`PUT`, one R2 read per `GET`. Values over 256 KiB were never held in the
memory cache, so streaming doesn't add R2 reads either. Three costs
change:

- **Durable Object time.** The key's Durable Object is billed for the
  time it's busy, at 128 MB: seconds × 0.125 GB-s.
  - **Uploads** don't depend on the client's speed: Cloudflare's edge
    receives the whole request before the Worker runs. The object is busy
    only while sending to storage. Measured with IDrive e2: about 0.2 s for
    10 MiB and 5.4 s for 100 MiB (0.7 GB-s).
  - **Downloads** last as long as the client takes to receive them.

  | Download | At 50 Mbps | At 10 Mbps |
  |---|---|---|
  | 10 MB | 1.6 s → 0.2 GB-s | 8 s → 1 GB-s |
  | 100 MB | 16 s → 2 GB-s | 80 s → 10 GB-s |

  The paid plan includes 400,000 GB-s a month. That's about 200,000
  downloads of 100 MB at 50 Mbps. After that it's $12.50 per million
  GB-s, about $0.000125 for a 100 MB download at 10 Mbps. The free plan
  includes 13,000 GB-s a day, about 6,500 downloads of 100 MB at 50 Mbps.
- **Storage is multiplied by the versions kept.** A 100 MB value with
  `MAX_VERSIONS=10` can hold 1 GB. Lower `MAX_VERSIONS` for keys that
  store large files.
- **Egress depends on the storage backend.** R2 doesn't charge for data
  sent out. S3 providers usually do: AWS bills data transfer to the
  internet, Cloudflare included, per GB. IDrive e2 is free up to 3× the
  data stored, then $0.01/GB.

Example: 10,000 files of 10 MB (100 GB live), 100K uploads and 1M
downloads a month, `MAX_VERSIONS=3` (so Kiwi stores up to 300 GB):

| | Workers KV | Kiwi + R2 | Kiwi + S3 (Cloudflare only) |
|---|---|---|---|
| Clients at 50 Mbps | $54.50 | **$10.38** | $5.01 + provider |
| Clients at 10 Mbps | $54.50 | **$19.13** | $13.77 + provider |

- **Workers KV:** $49.50 of that is storage (100 GB at $0.50/GB). KV
  keeps only the latest version and accepts values up to 25 MiB.
- **Kiwi + R2:** the bill is mostly R2 storage ($5.37) and, for slow
  clients, Durable Object duration ($8.75).
- **Kiwi + S3:** the 10 TB of downloads a month is the provider's biggest
  line. On IDrive e2 it's about $91 of egress after the free 900 GB; on
  AWS it's higher. For large files that are read often, R2's free egress
  makes Kiwi + R2 the cheapest choice.

### Free plan, per day

| | Workers KV | Kiwi + R2 | Kiwi + S3 (Cloudflare only) |
|---|---|---|---|
| Reads | 100,000 | 100,000 (Workers requests) | 100,000 (Workers requests) |
| Writes | **1,000** | about 16,600 (R2's 1M writes a month ÷ 2 per `PUT`) | about 50,000–100,000 (SQLite's 100,000 rows a day) |
| Storage | 1 GB | 10 GB in R2, plus about 600,000 keys in SQLite | about 600,000 keys in SQLite, plus the provider's storage |

Each Kiwi request counts against both the Workers and the Durable Object
limit of 100,000 a day. Sources:
[Workers and Durable Objects pricing](https://developers.cloudflare.com/workers/platform/pricing/),
[R2 pricing](https://developers.cloudflare.com/r2/pricing/),
[KV pricing](https://developers.cloudflare.com/kv/platform/pricing/).
Prices change, so check the current pages before relying on these numbers.

## Deploy

```bash
pnpm install
npx wrangler r2 bucket create kiwi
npx wrangler secret put AUTH_TOKEN        # required: e.g. openssl rand -base64 32
npx wrangler secret put ENCRYPTION_KEY    # optional
pnpm run deploy
```

## Develop

```bash
echo "ALLOW_ANONYMOUS=true" > .dev.vars   # local only; .dev.vars is gitignored
pnpm dev          # local worker with simulated R2 and Durable Objects
pnpm test         # vitest in workerd; a second project runs with auth + encryption on
pnpm test:s3      # the API and storage tests against a throwaway S3 server (Versity Gateway, in Docker or Podman)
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
  Durable Object's SQLite row exists, and Kiwi replies then. The marker
  that listing reads, and pruning of old versions, are done just after the
  reply, before the key's next write starts. A new key can therefore be
  missing from `GET /kv?prefix=` for a few tens of milliseconds after its
  `PUT` returns. If the marker update fails, it is logged and corrected by
  the next write to the key. `GET` of the key itself is never affected.
- **Schema changes are migrations.** Each key's table records its schema
  version (none means version 1) and is upgraded in one transaction when its
  Durable Object next wakes, before it serves a request. A build older than a
  table's schema refuses to load that key rather than misread it. See
  `src/schema.ts`.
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
