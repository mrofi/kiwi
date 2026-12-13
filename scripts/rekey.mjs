#!/usr/bin/env node
// Runs a re-key over every key, page by page, in each storage profile.
//
//   KIWI_URL=https://kiwi.example.workers.dev KIWI_ADMIN_TOKEN=… node scripts/rekey.mjs rewrap [profile…]
//
// mode:     rewrap     re-encrypt data keys with the current master key (fast; SQLite only)
//           reencrypt  re-encrypt every stored value under a fresh data key (reads and writes all data)
// profiles: default "default"; list every profile in STORAGE_PROFILES.
//
// Safe to stop and rerun: work already done is skipped (rewrap) or redone harmlessly (reencrypt).
// Resume a stopped run from where it got to with KIWI_CURSOR=<cursor printed last>.
const [mode, ...profiles] = process.argv.slice(2);
const url = process.env.KIWI_URL?.replace(/\/$/, "");
const token = process.env.KIWI_ADMIN_TOKEN;
if (!["rewrap", "reencrypt"].includes(mode) || !url || !token) {
  console.error("usage: KIWI_URL=… KIWI_ADMIN_TOKEN=… node scripts/rekey.mjs rewrap|reencrypt [profile…]");
  process.exit(2);
}

let failed = 0;
let needsReencrypt = 0;
for (const profile of profiles.length ? profiles : ["default"]) {
  let cursor = process.env.KIWI_CURSOR ?? "";
  const sum = { keys: 0, versions: 0, rewrapped: 0, reencrypted: 0, skipped: 0, needsReencrypt: 0 };
  do {
    const q = new URLSearchParams({ mode, profile, limit: "20", ...(cursor ? { cursor } : {}) });
    const res = await fetch(`${url}/admin/rekey?${q}`, { method: "POST", headers: { Authorization: `Bearer ${token}` } });
    if (!res.ok) {
      console.error(`${profile}: ${res.status} ${await res.text()}`);
      process.exit(1);
    }
    const page = await res.json();
    for (const k of Object.keys(sum)) sum[k] += page[k];
    for (const e of page.errors) {
      failed++;
      console.error(`${profile}: ${e.key}: ${e.error}`);
    }
    cursor = page.cursor ?? "";
    console.log(
      `${profile}: ${sum.keys} keys, ${sum.versions} versions, ${sum.rewrapped} rewrapped, ` +
        `${sum.reencrypted} re-encrypted, ${sum.skipped} skipped, ${sum.needsReencrypt} need reencrypt` +
        (cursor ? ` (cursor ${cursor})` : " — done"),
    );
  } while (cursor);
  needsReencrypt += sum.needsReencrypt;
}
if (needsReencrypt) {
  console.error(
    `${needsReencrypt} version(s) have no data key (plain, or written before envelope encryption). ` +
      "rewrap can't move them: KEEP the previous master keys and run reencrypt before removing any.",
  );
  process.exitCode = 1;
}
if (failed) {
  console.error(`${failed} key(s) failed; fix the cause and run again.`);
  process.exit(1);
}
