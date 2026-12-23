# Handling a zero-day

A zero-day is a flaw that is being used, or could be, before there is a fix
for it. It may be in Kiwi, in a package, in the Workers runtime, or in
whatever you run in front of Kiwi. This guide is for whoever runs a Kiwi
store. [The drill](#the-drill) at the end runs every step on made-up data.

**The order matters:** contain, assess, fix, rotate, recover, reopen.
Rotating keys before the hole is closed hands the new ones over too, and
restoring values first can destroy the evidence.

## The first 15 minutes

1. **Write down the time** and keep a log from here on: what you saw, what
   you did, when. Every later step needs the time of the first bad request.
2. **Put one person in charge.** On your own, that's you. Fix nothing yet.
3. **Contain it** with the first row below that fits. If you can't tell
   which, take Kiwi off the internet. Being down for an hour is easier to
   recover from than an hour of someone else's writes.
4. **Save the logs.** Cloudflare keeps Workers Logs for up to 7 days, and
   they are the only record of who read what.
5. **Tell the people who depend on the store** that you're looking into a
   problem and when you'll write next. Leave out how the flaw works.

## Contain

| What you know | Do this | What still works |
|---|---|---|
| What a bad request looks like (a header, a path, an address) | [Block it](https://developers.cloudflare.com/waf/custom-rules/create-dashboard/) with a WAF custom rule on your domain | Everything else |
| One API key is being misused | `DELETE /admin/keys/{id}`. It can keep working for up to 30 seconds | Every other key |
| It began with your last deploy | `npx wrangler rollback` | Everything, on the older build |
| A token leaked, or callers can't be trusted | Lock the store: delete both tokens (below) | `/healthz` and `/readyz` only |
| The flaw gets past Kiwi's own checks, or you don't know | Take Kiwi off the internet (below) | Nothing |

**Lock the store.** With neither token set, Kiwi answers `503` to every
`/kv`, `/usage` and `/admin` request, API keys included. No data is touched.
Check first that `ALLOW_ANONYMOUS` isn't `true`, because that keeps `/kv` open.

```bash
npx wrangler secret delete AUTH_TOKEN     # each one deploys at once
npx wrangler secret delete ADMIN_TOKEN
```

> [!IMPORTANT]
> Setting *either* token again lets every existing API key back in. Before
> you do, put a rule or Cloudflare Access
> in front that lets only you through.

**Take Kiwi off the internet.** In the Cloudflare dashboard, open the
Worker's **Settings > Domains & Routes**, remove its domains and routes, and
disable `workers.dev`. Also set `"workers_dev": false` in `wrangler.jsonc`,
or the next deploy turns that address back on. Preview and version URLs are
[separate](https://developers.cloudflare.com/workers/configuration/routing/workers-dev/):
turn them off too.

Things that catch people out:

- **A rule on your domain doesn't cover `workers.dev`.** If both addresses
  are on, the flaw is still reachable at the other one.
- **A rollback changes code, not data.** Cloudflare
  [refuses one](https://developers.cloudflare.com/workers/versions-and-deployments/rollbacks/)
  that crosses a Durable Object class change, and a Kiwi build older than a
  key's table refuses to load that key. Afterwards, check that tokens you had
  replaced don't work again.
- **Deleted keys are on a clock.** They're purged after
  `DELETED_KEY_RETENTION_DAYS` (30 by default), locked or not.

## Assess

Answer four questions, in writing: since when, which owners, what was read,
what was written.

Kiwi has no admin route that reads an owner's data. Make a key for the job
and delete it when you're done:

```bash
A="Authorization: Bearer $KIWI_ADMIN_TOKEN"
curl -X POST -H "$A" $KIWI_URL/admin/keys -d '{"owner":"alice","name":"incident"}'
K="Authorization: Bearer kiwi_…"          # the secret it answers with
```

- **Changed and added keys.** `GET /kv` gives each live key's
  `LastModified`. Anything later than the first bad request is suspect.
- **Deleted keys aren't in that listing.** Look in the bucket: every key
  that still has history has a folder under `ver/`
  (`<owner>/ver/<key>/` for an API key owner). A folder there with no match
  in the listing is a deleted key.
- **What happened to one key.** `GET /kv/{key}/versions` shows each write and
  delete with its time. Save these answers before you restore anything:
  restoring is a write, and it can push the oldest version out.
- **What was read.** Kiwi keeps no record of reads. Only the request logs
  have them. If they were sampled, off or already gone, assume that
  everything the flaw could reach was read.

## Fix

- **A flaw in a package or in Cloudflare:** take the fixed release, or
  remove what uses it. `pnpm why <package>` shows where it comes in.
- **A flaw in your own code or setup:** make the smallest change that closes
  it, with a test that fails without it.
- **Test the hole, not only the app.** Send the bad request to the fixed
  build with the block lifted, from an address only you can reach. A `403`
  from your own rule proves nothing about the fix.

### If the flaw is in Kiwi itself

Please don't open a public issue or pull request that describes it: everyone
running Kiwi would be exposed before they could update.

- **Reporting one:** use **Report a vulnerability** on the repository's
  security tab. If it isn't there, open an issue that asks only for a private
  contact, with no details.
- **Maintaining a fork or this repository:** write the fix in a draft
  security advisory's
  [temporary private fork](https://docs.github.com/en/code-security/tutorials/fix-reported-vulnerabilities/collaborate-in-a-fork).
  CI doesn't run there, so run `pnpm typecheck`, `pnpm test` and
  `pnpm test:s3` yourself. Publish the advisory together with the fix.

## Rotate

Once the hole is closed, replace whatever it could have exposed:

| Could have been exposed | Replace it |
|---|---|
| `AUTH_TOKEN`, `ADMIN_TOKEN` | `npx wrangler secret put …` with a new value |
| API keys | Make new ones, pass them on, then delete the old ones |
| Bucket credentials | Make new ones at the provider, set the `S3_…` secrets, then revoke the old ones |
| `ENCRYPTION_KEY` | [Rotate it](../README.md#rotating-the-master-key) and run `pnpm rekey rewrap` |
| Your Cloudflare account | All of the above, and `pnpm rekey reencrypt` instead of `rewrap` |

Someone who had `ADMIN_TOKEN` could have made keys of their own. Go through
`GET /admin/keys` and delete any that you don't recognise.

## Recover

For each key on your list:

1. **It has a version from before the start:** read that version and write it
   back. Send the same `Content-Type`, and set the expiry again if the key had
   one, because a plain `PUT` makes it permanent.
   ```bash
   curl -H "$K" "$KIWI_URL/kv/prices?version=<id>" -o value
   curl -H "$K" -X PUT "$KIWI_URL/kv/prices" -H "Content-Type: text/plain" --data-binary @value
   ```
2. **It has none left:** restore it from your backup.
3. **It didn't exist before:** delete it.

**History isn't a backup.** Whoever can write a key can also use up its
history. Only a copy that Kiwi has no credentials for survives that.

## Reopen

Reopen when all of these are true:

- [ ] The bad request fails without the block in place.
- [ ] Old tokens and keys get `401`.
- [ ] A few keys of each affected owner read back as expected.
- [ ] Someone is watching `npx wrangler tail --status error`.

Then lift the block, delete your `incident` keys, and tell people what
happened: what was affected, from when to when, what you did, and what they
need to do, such as switching to a new key. If personal data was read, check
the reporting deadline that applies to you, because some are short.

Within a week, write down what let it in, what slowed you down, and one
change for each.

## Get ready now

- [ ] **A backup** in a second bucket whose credentials Kiwi doesn't have,
  and one restore from it that you've tried.
- [ ] **A list of keys** with that backup, so that a deleted key is noticed.
- [ ] **Your own domain** in front of Kiwi, with `workers.dev` off, so that a
  block covers everything.
- [ ] **Logs on**, and unsampled if you need to know who read what.
- [ ] **One API key per app**, so that you can cut one off alone.
- [ ] **Dependabot alerts** on your copy of the repository.
- [ ] **Two people** who can reach Cloudflare and the bucket.
- [ ] **This drill**, run in the last six months.

## The drill

```bash
pnpm drill
```

It runs in Cloudflare's local runtime, against a throwaway store with
made-up owners and values. It touches nothing deployed. The flaw is
pretend: a piece of the test stands in for something broken in front of
Kiwi, and lets a stranger act as any owner. Kiwi has no such bug. Everything
Kiwi does in response is real, and the drill fails if a step in this guide
stops working. It runs with `pnpm test` too.

```
before    2 owners, 5 keys, and a backup of alice's 4 outside Kiwi
day zero  a stranger read, changed, deleted, planted and overwrote alice's keys
contain   a block rule stopped the stranger (403); bob kept working
contain   with both tokens gone, all of /kv and /admin answered 503; /healthz stayed up
contain   setting a new ADMIN_TOKEN reopened /kv to every existing API key
assess    written since the start: planted, prices, stock; missing from the listing: notes
assess    Kiwi has no record of what was read: that is only in the request logs
fix       after the patch the same request got 401 with no block in place
rotate    new API keys, admin token and master key; 9 of 9 versions rewrapped
recover   prices and notes came back from Kiwi's history; planted was deleted
recover   stock had no good version left, so only the backup could restore it
reopen    all of alice's and bob's values match what they had before
```

What it can't show is Cloudflare's side: WAF rules, routes, secrets and
rollbacks. Practise those by hand on a test deployment.

### With people

The drill checks Kiwi. To check yourselves, take 45 minutes and a test
deployment with made-up data. One person reads the cards aloud and answers
questions. Everyone else says, or does, what they would do.

| Minute | Card |
|---|---|
| 0 | A customer writes: "Our price list says everything costs 0. We didn't change it." |
| 10 | The logs show requests from an address nobody knows, on two owners' keys, since 02:10 last night. |
| 20 | It's a flaw in a library in front of Kiwi. There's no fix yet, and a write-up is public. |
| 30 | The fix is out. The customer asks what was read, and whether their data is safe. |
| 40 | Stop. How long until it was contained? What did you have to look up? Who couldn't get in? |
