# 🥝 Kiwi

[![CI](https://github.com/mrofi/kiwi/actions/workflows/ci.yml/badge.svg)](https://github.com/mrofi/kiwi/actions/workflows/ci.yml)

**Key-value In Workers, Instantly.** A versioned key-value store that runs
on Cloudflare: one Worker, one Durable Object class, and one bucket,
either R2 or any S3-compatible service. There are no servers, peers or cluster.

Kiwi is the Cloudflare-native sibling of
[`kv-store`](https://github.com/mrofi/kv-store) (Go, S3-backed). It speaks
the same HTTP API with the same headers and JSON field names, so a client
can switch between them.

> [!NOTE]
> **Status: early.** CI runs the test suite in Cloudflare's local runtime
> against simulated R2 and a real S3-compatible server (Versity Gateway).
> Kiwi has run on Cloudflare with an S3-compatible storage service, tested
> with values from 1 KiB to 100 MiB, encrypted and not. It hasn't yet run on
> R2 or AWS S3, or under sustained load. Try it on non-critical data first.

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
                      <owner>/ver/…, <owner>/kv/…   the same, for each API key owner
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

With many keys, their indexes can share [one table per
namespace](#shared-tables) instead, which costs less.

## Features

- **Versioned writes.** Each `PUT` creates a new version. `DELETE` leaves a
  delete marker, the way S3 versioning does, and older versions stay
  readable by id.
- **Version cap** (`MAX_VERSIONS`). Older versions and their blobs are
  pruned on each write. A key can keep fewer with `Kiwi-Max-Versions`, and
  an API key owner can be allowed more; see [Versions per key](#versions-per-key).
- **Cleanup of deleted keys** (`DELETED_KEY_RETENTION_DAYS`). A deleted
  key's history stays readable for 30 days by default. After that, an alarm
  purges its blobs and its Durable Object storage.
- **Expiring keys.** A `PUT` with `Kiwi-Expires-In: <seconds>` or
  `Kiwi-Expires-At: <unix seconds>` makes the value expire, for sessions,
  locks and one-time codes. See [Expiring keys](#expiring-keys).
- **Counters.** `POST /kv/{key}/incr` adds to a whole number and answers
  with the new value, without losing a count under concurrent calls. See
  [Counters](#counters).
- **Compare-and-swap.** `If-Match: <versionId>` updates or deletes the key
  only if that version is still current. `If-None-Match: *` creates the key only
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
- **Optional envelope encryption at rest** (`ENCRYPTION_KEY`). Each
  version is encrypted with its own random data key, and that key is kept,
  encrypted by your master key, in Cloudflare rather than in the bucket.
  The master key can be rotated without rewriting data. See
  [Encryption](#encryption).
- **Bearer auth, required by default** (`AUTH_TOKEN`). Workers URLs are
  public, so without a token `/kv` answers `503` until you set
  `AUTH_TOKEN` or `ADMIN_TOKEN` (or explicitly opt out with
  `ALLOW_ANONYMOUS=true`). The token is compared in constant time.
- **API keys with per-owner storage and limits.** You make keys with
  `/admin/keys`. Each key belongs to an owner, who gets a private namespace
  and an optional storage limit. See [API keys](#api-keys).
- **Content-Type is kept.** The `Content-Type` sent with a `PUT` is
  returned on `GET`.

## API

| Method | Path | Purpose |
|---|---|---|
| `PUT` | `/kv/{key}` | Create or update. Accepts `If-Match`, `If-None-Match: *`, `Kiwi-Max-Versions` ([versions per key](#versions-per-key)) and `Kiwi-Expires-In` or `Kiwi-Expires-At` ([expiring keys](#expiring-keys)). Values over `STREAM_THRESHOLD` need `Content-Length`; without it the answer is `411` |
| `GET` | `/kv/{key}` | Get the latest value |
| `GET` | `/kv/{key}?version={id}` | Get a specific historical version |
| `HEAD` | `/kv/{key}` | Get the latest version's headers only |
| `POST` | `/kv/{key}/incr` | Add the whole number in the body (default `1`, may be negative) and answer with the new value. Accepts `If-Match`, `Kiwi-Max-Versions`, and `Kiwi-Expires-In` or `Kiwi-Expires-At` ([counters](#counters)) |
| `GET` | `/kv/{key}/versions` | Version history, newest first. `Kiwi-Max-Versions` says how many the key keeps |
| `DELETE` | `/kv/{key}` | Delete. Leaves a delete marker; history stays. Accepts `If-Match` |
| `GET` | `/kv?prefix=&cursor=&limit=` | List live keys: `{ keys: [{Key, Size, LastModified, VersionID}], cursor }` |
| `GET` | `/usage` | API key callers: `{ owner, used, limit }` in bytes. `404` for other callers |
| `POST` | `/admin/rekey?mode=&profile=&cursor=` | Re-key stored versions (`ADMIN_TOKEN`); see [Rotating the master key](#rotating-the-master-key) |
| `POST` | `/admin/move?profile=&cursor=` | Move keys into shared tables, or back (`ADMIN_TOKEN`); see [Shared tables](#shared-tables) |
| | `/admin/keys`, `/admin/owners` | Manage API keys, storage limits and version ceilings (`ADMIN_TOKEN`); see [API keys](#api-keys) |
| `GET` | `/healthz` | Liveness |
| `GET` | `/readyz` | Readiness: `200` if the storage backend is reachable, `503` if not |

Responses carry `X-Version-Id`, `X-ETag` (the storage backend's etag for the stored bytes),
`X-Updated-At` and `ETag: "<versionId>"`, plus `Kiwi-Expires-At` when the
latest version expires. A key must not be empty, must not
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
| `MAX_VERSIONS` | var | `10` | Versions kept per key, delete markers included, unless the key asks for fewer or its owner allows more. At most 1000 |
| `MAX_VALUE_SIZE` | var | `104857600` (100 MB) | Largest value allowed, in bytes. Larger bodies get `413`. Your Cloudflare plan's request-body limit also applies (100 MB on Free and Pro) |
| `STREAM_THRESHOLD` | var | `262144` (256 KiB) | Values larger than this stream instead of being buffered. At most 31 MiB. Measured in production, a buffered 1 MiB write used 8 ms of Worker CPU, close to the free plan's 10 ms, while a streamed value of any size used 1–5 ms |
| `CACHE_MAX_VALUE_SIZE` | var | `262144` (256 KiB) | Largest value kept in a Durable Object's memory. Bigger values are always read from storage. Capped at `STREAM_THRESHOLD` |
| `VERSION_OVERHEAD_BYTES` | var | `0` | Bytes each stored version counts toward its owner's [storage limit](#storage-limits) on top of its value, for the row, blob and listing entry every version costs. Delete markers count nothing. At most 1 MiB. Set it before owners store data: changing it later leaves existing counts off by the difference |
| `DELETED_KEY_RETENTION_DAYS` | var | `30` | Days a deleted key keeps its history before it is purged. `never` keeps it forever |
| `LOCATION_HINT` | var | *(empty)* | Region where a key's Durable Object is created on first use: `wnam`, `enam`, `sam`, `weur`, `eeur`, `apac`, `apac-ne`, `apac-se`, `oc`, `afr` or `me`. Empty means near the first request. Unknown values are logged and ignored |
| `SHARED_TABLES` | var | `off` | Where the index of a key is kept: `off`, in a Durable Object of its own; `on`, in one table for its whole namespace; `move` and `back`, on the way from one to the other. See [Shared tables](#shared-tables) |
| `AUTH_TOKEN` | secret | *(unset)* | Bearer token for the shared namespace on `/kv` routes. If neither it nor `ADMIN_TOKEN` is set, `/kv` answers `503` |
| `ALLOW_ANONYMOUS` | var | `false` | `true` serves `/kv` without a token when `AUTH_TOKEN` is unset. Only for private networks or throwaway use |
| `ENCRYPTION_KEY` | secret | *(unset)* | Master key: base64-encoded 32 bytes (`openssl rand -base64 32`). Turns on encryption for new writes |
| `ENCRYPTION_KEYS_PREVIOUS` | secret | *(unset)* | Earlier master keys, comma-separated, kept only during a [rotation](#rotating-the-master-key) |
| `ADMIN_TOKEN` | secret | *(unset)* | Bearer token for `/admin/*`: API keys, storage limits and re-keying. Separate from `AUTH_TOKEN`, so data clients can't make keys or start a re-encryption. Without it, admin endpoints are off |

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
- **Each version records its format.** Its row says `plain`, `env-gcm` or
  `env-stream` (or, for values written before envelope encryption, `gcm`
  or `gcm-stream`), so reads never guess.

## API keys

Besides the single `AUTH_TOKEN`, you can give out API keys, each with its
own storage. Keys are made and removed by you, with `ADMIN_TOKEN`:

```bash
A="Authorization: Bearer $KIWI_ADMIN_TOKEN"

# Make a key for an owner (and set the owner's limit). The secret is shown once.
curl -X POST -H "$A" https://…/admin/keys -d '{"owner":"alice","name":"laptop","limit":"5GB"}'
# → {"id":"key_9c1e…","owner":"alice","name":"laptop","createdAt":"…","secret":"kiwi_6Jx…"}

curl -H "$A" https://…/admin/keys                 # all keys (never secrets); ?owner=alice for one owner
curl -X DELETE -H "$A" https://…/admin/keys/key_9c1e…
curl -H "$A" https://…/admin/owners               # owners with limit, keys and bytes used
curl -X PUT -H "$A" https://…/admin/owners/alice -d '{"limit":"10GB"}'   # or {"limit": null} for none
curl -X PUT -H "$A" https://…/admin/owners/alice -d '{"maxVersions":50}' # or null for MAX_VERSIONS
curl -X POST -H "$A" 'https://…/admin/owners/alice/trim?dryRun=1'      # see Versions per key
curl -X DELETE -H "$A" https://…/admin/owners/alice   # only once it has no keys and no stored data
```

The owner then uses the key like `AUTH_TOKEN`:
`curl -H "Authorization: Bearer kiwi_6Jx…" https://…/kv/notes`.

- **Each owner has a private namespace.** `/kv/notes` from Alice's key is
  stored under `alice/` in the bucket (`alice/ver/notes/…`), in its own
  Durable Object. Owners can't see or reach each other's keys, including
  through listing, and can't reach the shared namespace of `AUTH_TOKEN`.
  An owner can have several keys, which share its data and its limit.
- **Deleting an owner** is refused (`409`) while it still has keys, or
  anything stored, empty values included. Deleted keys count until they are
  purged after their retention period, so an owner's name is never reused
  over someone else's data.
- **Owner names** are 1–64 letters, digits, `_` or `-`. `ver` and `kv` are
  taken by the shared namespace's folders.
- **Only hashes are stored.** Kiwi keeps a SHA-256 hash of each key in one
  Durable Object (`API_KEYS`), never the key itself. A lost key can't be
  shown again: make a new one and delete the old.
- **Changes take effect within 30 seconds.** Each Worker isolate remembers
  a key for 30 s, so a deleted key or a changed limit or ceiling can take that long to
  reach every request. A busy key costs at most one registry lookup per
  isolate every 30 s.
- **Unknown keys are throttled.** An address that sends more than 50
  different `kiwi_…` tokens that aren't keys within 10 seconds gets `429`
  with `Retry-After` for new ones. Keys already in use from that address keep
  working. IPv6 addresses are counted by their /64, and each Worker isolate
  counts on its own, so this isn't a rate limit for your store: for that,
  use Cloudflare's rate limiting rules.

### Storage limits

- **The value.** A number of bytes, or a size such as `500MB`, `1.5GB` or
  `10GiB` (KB/MB/GB/TB are powers of 1000, KiB/MiB/GiB/TiB of 1024), or
  `null` for no limit. New owners have no limit.
- **What counts.** Every version an owner keeps: history up to
  `MAX_VERSIONS`, plus deleted keys still within their retention period.
  Each version counts its value's bytes, plus `VERSION_OVERHEAD_BYTES` if
  set, so that empty or tiny values can't add up to an unlimited number
  of keys.
  Space comes back as old versions are pruned and deleted keys are purged.
  Lower `MAX_VERSIONS` to make a limit go further.
- **When it's full.** A write that would go over gets `507 Insufficient
  Storage`, with `X-Storage-Used` and `X-Storage-Limit` headers. It's
  refused before the upload is read. `GET /usage` shows the owner where
  they stand.
- **Exact under concurrency.** Each owner's usage is kept in its own Durable
  Object (`USAGE`), and a write reserves its size before uploading, so
  parallel uploads can't overshoot together. With
  [shared tables](#shared-tables) it is kept beside the owner's keys instead.
- **Cost.** An owner's write also writes one row to their usage counter,
  so it counts as 2 SQLite rows instead of 1. With shared tables it doesn't.

### Expiring keys

- **Setting it.** A `PUT` with `Kiwi-Expires-In: 3600` expires the value an
  hour from now. `Kiwi-Expires-At: 1767225600` expires it at that Unix time,
  in seconds. Send one or the other, not both. The time must be in the
  future and at most 10 years away; anything else is refused with `400`,
  and nothing is written.
- **Every write decides.** A `PUT` without either header makes the new
  value permanent, and a `PUT` with one sets a new expiry. An
  [increment](#counters) keeps the expiry unless it sends one. `DELETE`
  drops the expiry along with the value.
- **Reading it.** The answer to the `PUT`, and every `GET` and `HEAD` of
  the latest value, carry `Kiwi-Expires-At` in Unix seconds. Older versions
  read by `?version=` never carry it.
- **Once it's past.** The key reads as missing (`404`) at once, so
  `If-None-Match: *` can create it again and `If-Match` with the old
  version fails with `412`. An alarm then removes the key for good, history
  included, normally within seconds: its blobs, its listing entry and its
  storage, and an owner gets the space back. Unlike a `DELETE`, nothing is
  kept for `DELETED_KEY_RETENTION_DAYS`, so short-lived values don't pile up.
- **Locks.** `PUT` with `If-None-Match: *` and `Kiwi-Expires-In: 30` takes a
  lock that frees itself if its holder dies. `DELETE` with `If-Match` and the
  lock's version gives it back only while it is still yours.
- **Cost.** An expiring write stores one more small row and sets an alarm;
  writing the same `Kiwi-Expires-At` again stores nothing more. Each expiry
  runs the alarm once (one Durable Object request) to remove the key. A key
  without an expiry costs nothing extra.

### Counters

```bash
curl -H "$AUTH" -X POST https://kiwi.example.workers.dev/kv/page.views/incr          # → 1
curl -H "$AUTH" -X POST https://kiwi.example.workers.dev/kv/page.views/incr -d '-5'  # → -4
```

- **What it does.** Reads the key's value as a whole number, adds the
  amount in the body (`1` if the body is empty), writes the sum as a new
  version and answers `200` with it as `text/plain`, plus the usual version
  headers. A missing or deleted key counts as `0`.
- **Nothing is lost.** Each key's writes run one at a time, so 100
  concurrent calls of `+1` always add 100.
- **Plain values.** The value is stored as text, so `GET` reads it as
  `42`, and a `PUT` of `41` can be counted on from.
- **Windows.** An increment keeps the key's expiry. Send `Kiwi-Expires-In`
  or `Kiwi-Expires-At` with it to set a new one. For a rate limit per
  minute, send the end of the current minute as `Kiwi-Expires-At` on every
  call: the deadline is the same each time, so it costs nothing more, and
  the count starts again from `0` once the key expires.
- **Refusals.** A body that isn't a whole number gets `400`, and one over
  32 bytes gets `413` before it is read. A value that isn't a whole number,
  or a sum beyond ±9007199254740991, gets `409` and is left as it was.
  `If-Match` fails with `412` as on a `PUT`.
- **Cost.** Each call is a write: a new version (pruned like any other),
  one Durable Object request, and the few bytes it stores counted toward
  the owner's storage limit.

### Versions per key

- **The default.** Every key keeps `MAX_VERSIONS` versions, delete markers
  included.
- **A key's own number.** A `PUT` with `Kiwi-Max-Versions: 3` makes that key
  keep 3 from then on, and `Kiwi-Max-Versions: default` goes back to
  `MAX_VERSIONS`. Without the header a write leaves the setting as it is.
  The number must be from 1 to the owner's ceiling: a larger one is refused
  with `400` (and nothing is written), rather than quietly lowered. The
  answer to that `PUT`, and `GET /kv/{key}/versions`, carry
  `Kiwi-Max-Versions` with the number the key keeps.
- **An owner's ceiling.** By default an owner's keys can ask for at most
  `MAX_VERSIONS`. `PUT /admin/owners/{owner}` with `{"maxVersions": 50}`
  lets them ask for up to 50 (at most 1000), without changing the default
  of keys that don't ask. `null` goes back to `MAX_VERSIONS`.
- **Lowering a ceiling.** A key set above the new ceiling keeps its setting
  but is pruned to the ceiling, at its next write or delete. To prune all
  of an owner's keys now, run `POST /admin/owners/{owner}/trim`. With
  `?dryRun=1` it only counts what would go (`removed` versions and their
  `bytes`); add `&max=10` to count for a ceiling you haven't set yet. Each
  call covers one page of keys (`limit`, default 50) of one `profile`
  (default `default`); repeat with the `cursor` it returns until it's
  `null`. Pruned versions are gone for good, and their space comes back to
  the owner's usage.
- **Cost.** More versions means more stored bytes, which count toward the
  owner's storage limit. Looking a version up by id scans the key's rows
  (there's no index, so writes stay at one row each), which the cap of 1000
  keeps small.

## Encryption

With `ENCRYPTION_KEY` set, Kiwi uses envelope encryption
(`src/envelope.ts`):

```
data key  = 32 random bytes, new for every version
value     = AES-256-GCM(data key)   single-shot up to STREAM_THRESHOLD, chunked above
wrapped   = masterKeyId(8) ‖ nonce(12) ‖ AES-256-GCM(master key, data key,
                                                     aad = "kiwi dek v1" ‖ [key, versionId])
```

The value goes to the bucket. The wrapped data key (68 bytes) goes in the
key's Durable Object, in Cloudflare.

- **The bucket alone is useless, even with the master key.** Reading a
  value takes the master key, the bucket and the Durable Object's storage.
  With S3 storage those sit with two different companies.
- **Rotation doesn't rewrite data.** Changing the master key only
  re-encrypts the data keys: 68 bytes per version, in SQLite.
- **A wrapped data key can't be moved.** It is bound to its key name and
  version id, so swapping rows fails to decrypt.
- **Each wrapped key names its master key** by an 8-byte fingerprint
  (the first bytes of a SHA-256 hash of it), so several master keys can be
  configured during a rotation and errors say which one is missing.
- **Not readable by the Go kv-store.** Earlier Kiwi versions encrypted
  small values directly with the master key in the Go layout. Those are
  still read, and `reencrypt` converts them.

### What a leaked key exposes

| Leaked | Readable by an attacker |
|---|---|
| Master key only | Nothing |
| Bucket only | Nothing |
| Master key and bucket | Nothing: the data keys aren't in the bucket |
| Master key, bucket and the Durable Object storage (your Cloudflare account) | Everything, until you rotate |

This holds for versions written with envelope encryption. Older versions
need `reencrypt` first (step 2 below reports them): ones encrypted directly
with the master key are readable with the master key and the bucket, and
ones stored unencrypted are readable from the bucket alone.

**Turn off object versioning on S3 buckets**, or expire noncurrent versions
quickly (see [Bucket versioning](#bucket-versioning-leave-it-off)).
Otherwise a "deleted" object stays in the bucket as an old version, and
`reencrypt`'s deletion of old copies doesn't remove anything.

A key leaked from your machine or password manager is the likely case.
Rotate and `rewrap` (below): the wrapped data keys are replaced, so the old
master key stops being useful. If your Cloudflare account itself may have
been read, the data keys may have been taken too: run `reencrypt`, which
gives every version a new data key and deletes the old copies. Nothing can
protect copies an attacker already downloaded.

### Rotating the master key

1. Add the old key as previous, then set the new one. Each `secret put`
   takes effect at once, so do it in this order, so that there is no
   moment when the old key is missing:
   ```bash
   npx wrangler secret put ENCRYPTION_KEYS_PREVIOUS < old-key.txt
   openssl rand -base64 32 > new-key.txt    # back this up before going on
   npx wrangler secret put ENCRYPTION_KEY < new-key.txt
   ```
   New writes use the new key. Existing versions stay readable through
   the old one.
2. Re-wrap every data key with the new key:
   ```bash
   KIWI_URL=https://… KIWI_ADMIN_TOKEN=… pnpm rekey rewrap [profile…]
   ```
   List every storage profile if you use more than `default`. It's safe to
   stop and rerun. It reports any key it couldn't process, and the number
   of versions that **need reencrypt**: plain ones, or ones written before
   envelope encryption. Those don't have a data key to re-wrap. If there
   are any, run `pnpm rekey reencrypt` too.
3. Only once the run reports no errors and **0 need reencrypt**, remove the
   old key: `npx wrangler secret delete ENCRYPTION_KEYS_PREVIOUS`, then destroy
   every copy of it. The script exits with an error while either is
   non-zero.

For the worst case, or to convert values written before envelope
encryption (including values stored unencrypted), run `pnpm rekey
reencrypt` at step 2 instead.
- **Cost:** it reads and writes every stored version, about 10–20 ms of
  Durable Object CPU per MiB.
- **Crash-safe:** each version is written to a new object (`…/<versionId>.g1`),
  the row switches over in one statement, and only then are the earlier
  copies deleted. If that deletion fails, the key is reported as an error,
  and running `reencrypt` again finishes it. A version whose re-encrypted
  form would exceed the backend's object limit is skipped and counted.
- **Version ids don't change, but `X-ETag` does.** It is the backend's
  etag for the stored bytes, which are new.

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

### Bucket versioning: leave it off

Kiwi keeps its own version history, so the provider's object versioning
adds nothing and gets in the way.

- **Kiwi never overwrites a stored version.** Every write is a new,
  immutable object (`ver/<key>/<versionId>`), indexed in the key's Durable
  Object. Old versions stay readable with `?version=` up to `MAX_VERSIONS`.
  A delete only adds a delete marker, and the data stays for
  `DELETED_KEY_RETENTION_DAYS`.
- **Kiwi only deletes on purpose:** versions past `MAX_VERSIONS`, keys
  purged after their retention, and old copies replaced by `reencrypt`.
  Bucket versioning would keep a hidden copy of each of those. You keep
  paying to store them, and old data you meant to remove stays readable to
  anyone with the bucket's credentials.

On a bucket that already has versioning, suspend it, and add a lifecycle
rule that expires noncurrent versions, so that copies written before the
suspension are still cleaned up:

```xml
<LifecycleConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
  <Rule>
    <ID>kiwi-expire-old-copies</ID>
    <Filter><Prefix></Prefix></Filter>
    <Status>Enabled</Status>
    <NoncurrentVersionExpiration><NoncurrentDays>1</NoncurrentDays></NoncurrentVersionExpiration>
    <Expiration><ExpiredObjectDeleteMarker>true</ExpiredObjectDeleteMarker></Expiration>
  </Rule>
</LifecycleConfiguration>
```

Most providers also offer both settings in their web console. R2 has no
object versioning.

**What versioning would have protected against** is someone deleting
objects in the bucket directly, outside Kiwi: a leaked bucket key, or a
bug. Kiwi's history lives in the same bucket, so it can't help there. For
that, back the bucket up to a second one whose credentials Kiwi doesn't
hold, rather than turning versioning back on.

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

## Shared tables

By default every key has a Durable Object, and a small SQLite database, of
its own. That is simple and spreads load well, but each database takes at
least 12 KB, and creating it is most of what a new key costs. With
`SHARED_TABLES` set to `on`, all of a namespace's keys (one API key owner's,
or the shared namespace's) are in one table, one row a key.

Nothing changes for clients: the same routes and answers, versions, expiry,
counters, `If-Match`, limits and encryption. The bytes stay in the bucket
under the same names. Kiwi's tests run both ways.

| Per million, Cloudflare's rates past the included amounts | Object per key | Shared table |
|---|---|---|
| `PUT` of a new key | $5.45: 5 rows, 3 requests | $1.17: 1 row, 1 request |
| `PUT` of an existing key | $2.45, or $4.60 when it drops an old version | $1.17 |
| `GET` | $0.15 | $0.15 |
| Storage, per million keys and month | $2.46 (12 KB a key) | $0.03 to $0.06 (160 to 290 bytes a key and version) |

The figures are for keys of an API key owner, counted with SQLite's own row
counters. The Worker's own request ($0.30 per million) and the bucket come on
top, the same for both. Without an owner no storage is counted, which takes
off a row and two requests per `PUT` with an object per key, and $0.02 with a
shared table.

What to know before turning it on:

- **A namespace shares one object's throughput**, roughly 1k requests per
  second, and its 10 GB of SQLite. That is for the index only: tens of
  millions of keys. A namespace that needs more is better off with an object
  per key.
- **A namespace lives in one place**: where its first request came from, or
  the `LOCATION_HINT` region. Versions still go to the bucket their
  [route](#regions) names.
- **An owner's storage total is kept in the table's object**, in memory, and
  stored after every 50 changes or 64 KB: stored each time, it would be a
  second row per write. When Cloudflare stops an idle object, the total
  forgets what came since. `GET /usage` and the admin routes add up the rows
  again then, so what they show is always right. The limit goes by the total
  stored last, and Kiwi adds up the rows again within an hour of writes (in
  tables of more than 100,000 keys, an hour for every 100,000, up to a day).
  An owner who writes small values now and then can go over the limit by that
  much.
- **A namespace that is written to without a pause keeps its object awake**:
  at most 324,000 GB-s a month, which fits in the 400,000 GB-s the paid plan
  includes for one such namespace and costs about $4 for each one more.
- **Finding a key by a hash of its name** saves a row for every new key, which
  an index on the names would write. Two names with the same hash are kept
  apart, at two more rows for the second one. The hash has 53 bits, so few
  tables under 100 million keys have such a pair.
- **Expired keys are removed up to 10 seconds late**, or later when many end
  at once. Reads never return them, but `GET /kv` can still list one until
  then. On Cloudflare's free plan one run may make 50 storage calls, which is
  about 16 keys of one version, or 4 of 10, every 10 seconds.

### Turning it on

A new Kiwi can start with `"SHARED_TABLES": "on"`. One that has keys moves
them first:

1. Deploy with `"SHARED_TABLES": "move"`, to all traffic at once rather than
   gradually. Each key moves when it is next used, with its history, settings
   and expiry. A request for a key that isn't there costs one more Durable
   Object request meanwhile.
2. Move the rest:

   ```bash
   KIWI_URL=https://kiwi.example.workers.dev KIWI_ADMIN_TOKEN=… pnpm move-keys
   ```

   It calls `POST /admin/move` for every page of keys. Name every profile
   after the command if you use [regions](#regions).
3. Once it ends without errors, deploy with `"SHARED_TABLES": "on"`.

**Never go straight from `off` to `on`, or back, on a Kiwi with keys:** it
would look in the wrong place, and every key would seem to be gone. Nothing is
lost, and `move` or `back` finds them again. To undo a move, do the same steps
with `"back"`, then `"off"`.

**A shared table with an index on names**, as Kiwi first made them, is
rewritten once, when its object next starts. A Kiwi from before that can't
write to it any more, so going back to one takes `"back"`, then `"off"` first.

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
| Per key | — | about 12 KB of SQLite (5 GB free, then $0.20/GB-month), or 160 to 290 bytes in a [shared table](#shared-tables) | same |

### Monthly estimates

| Scenario | Writes | Reads | Data | Keys | Workers KV | Kiwi + R2 | Kiwi + S3 (Cloudflare only) |
|---|---|---|---|---|---|---|---|
| Small | 300K | 3M | 1 GB | 100K | **$5.00** | $5.34 | $5.34 |
| Medium | 1M | 10M | 1 GB | 100K | **$5.30** | $11.30 | $6.80 |
| Read-heavy | 1M | 100M | 1 GB | 100K | $77.30 | $51.80 | **$47.30** |
| Write-heavy | 10M | 20M | 10 GB | 1M | $65.50 | $102.31 | **$16.81** |
| Large | 10M | 100M | 100 GB | 1M | $174.50 | $139.97 | **$52.81** |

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
  keys add only about $1.46/month of SQLite storage. Add your provider's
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
    only while sending to storage. Measured with an S3-compatible service:
    about 0.2 s for 10 MiB and 5.4 s for 100 MiB (0.7 GB-s).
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
| Storage | 1 GB | 10 GB in R2, plus about 400,000 keys in SQLite | about 400,000 keys in SQLite, plus the provider's storage |

Each Kiwi request counts against both the Workers and the Durable Object
limit of 100,000 a day. Sources:
[Workers and Durable Objects pricing](https://developers.cloudflare.com/workers/platform/pricing/),
[R2 pricing](https://developers.cloudflare.com/r2/pricing/),
[KV pricing](https://developers.cloudflare.com/kv/platform/pricing/).
Prices change, so check the current pages before relying on these numbers.

## Logs

Kiwi writes to the Worker's console only when something goes wrong, and
never logs values, keys' contents or tokens. `observability` is on in
`wrangler.jsonc`, so Cloudflare's
[Workers Logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/)
keeps these lines, plus one invocation log per request.

| Line | Means |
|---|---|
| `kiwi: request failed: …` | A request answered `500`. The error is logged here, not sent to the client |
| `kiwi: readyz check failed: …` | `/readyz` answered `503`: a storage backend is unreachable or refuses the credentials, or an encryption key is malformed |
| `kiwi: refusing /kv requests: …` | None of `AUTH_TOKEN`, `ADMIN_TOKEN` or `ALLOW_ANONYMOUS` is set |
| `kiwi: housekeeping failed (retried on the next write): …` | After a write: updating the listing marker or pruning old versions failed. The write itself succeeded |
| `kiwi: updating storage usage failed: …` | An API key owner's usage counter missed an update after a write, so it may be off until corrected |
| `kiwi: rekey … failed for a key: …` | `/admin/rekey` couldn't re-key one key; it is also listed in the response's `errors` |
| `kiwi: ignoring unknown LOCATION_HINT …` | A configuration typo (warning) |

**Invocation logs.** Cloudflare records each request's method, URL
(with query), status, request headers and some request details. It
redacts headers whose names contain `auth`, `key` or `token`, so bearer
tokens aren't stored, but **client IP addresses are** (`cf-connecting-ip`).
Bodies are never logged. Logs are kept for up to 7 days; see Cloudflare's
[observability pricing](https://developers.cloudflare.com/observability/pricing/)
for costs.

**Viewing them:** the Cloudflare dashboard (Workers & Pages → kiwi →
Observability), or live:

```bash
npx wrangler tail                      # every request, as it happens
npx wrangler tail --status error       # failures only
```

**Turning them down.** To keep fewer invocation logs (or fewer IP
addresses), sample them in `wrangler.jsonc`:
`"observability": { "enabled": true, "head_sampling_rate": 0.1 }` keeps
10% of requests. Set `"enabled": false` to keep none; `wrangler tail`
still works.

Kiwi has no per-key access log of its own. To build one, wrap the
Worker's `fetch`: `lookupKey` (`src/apikeys.ts`) tells you the key's id and
owner, and `BlobStore.putBlob` / `listPaths` let you keep log files in
the same bucket under a prefix starting with `_`, which owner names can't
use.

## Deploy

```bash
pnpm install
npx wrangler r2 bucket create kiwi
npx wrangler secret put AUTH_TOKEN        # required: e.g. openssl rand -base64 32
npx wrangler secret put ENCRYPTION_KEY    # optional; back it up: losing it loses the data
npx wrangler secret put ADMIN_TOKEN       # optional: enables /admin/rekey for key rotation
pnpm run deploy
```

## Develop

```bash
echo "ALLOW_ANONYMOUS=true" > .dev.vars   # local only; .dev.vars is gitignored
pnpm dev          # local worker with simulated R2 and Durable Objects
pnpm test         # vitest in workerd; a second project runs with auth + encryption on
pnpm test:s3      # the API and storage tests against a throwaway S3 server (Versity Gateway, in Docker or Podman)
pnpm drill        # only the zero-day drill (also part of pnpm test); see docs/zero-day.md
pnpm typecheck
```

## When something goes wrong

[Handling a zero-day](docs/zero-day.md) covers a flaw that is being used
before there is a fix: how to contain it, find out what was touched, rotate,
restore and reopen. `pnpm drill` runs those steps on made-up data.

## Trade-offs and edge cases

- **Location.** Each key's Durable Object lives in one data centre, chosen
  when the key is first used: near that first request, or in the
  `LOCATION_HINT` region if one is set. It never moves after that, so
  changing `LOCATION_HINT` affects only keys created afterwards, and keys
  purged and created again. Reads from far away pay the round trip. In
  exchange, every read is strongly consistent and there is no stale
  window.
- **Per-key throughput.** One Durable Object handles roughly 1k requests
  per second. Spread hot traffic across several keys rather than one. With
  [shared tables](#shared-tables), that is the limit of a whole namespace.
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
  version. A key's first write costs 4 rows, because it also creates the
  table and records its schema version. A delete is about 3 rows: the
  marker, the key name and the alarm. A key takes about 12 KB of SQLite
  storage, and a read of a missing key writes nothing. The free plan's 100,000 rows written a day allows
  about 50,000 writes a day, and its 5 GB holds about 400,000 keys.
  Purging deleted keys returns their space.
- **Changing `ENCRYPTION_KEY` without rotating** makes existing versions
  unreadable until the old key is back, as `ENCRYPTION_KEYS_PREVIOUS` or as
  the current key. Follow [Rotating the master key](#rotating-the-master-key).
  Removing it altogether turns encryption off for new writes only.
- **Losing every copy of a master key loses the data** its data keys
  were wrapped with. Keep a backup somewhere safe.
