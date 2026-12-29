#!/usr/bin/env node
// Moves every key into the shared tables (SHARED_TABLES "move") or back into
// objects of their own ("back"), page by page, in each storage profile.
//
//   KIWI_URL=https://kiwi.example.workers.dev KIWI_ADMIN_TOKEN=… node scripts/move-keys.mjs [profile…]
//
// profiles: default "default"; list every profile in STORAGE_PROFILES.
//
// Safe to stop and rerun: keys already moved are only looked at.
// Resume a stopped run from where it got to with KIWI_CURSOR=<cursor printed last>.
const profiles = process.argv.slice(2);
const url = process.env.KIWI_URL?.replace(/\/$/, "");
const token = process.env.KIWI_ADMIN_TOKEN;
if (!url || !token) {
  console.error("usage: KIWI_URL=… KIWI_ADMIN_TOKEN=… node scripts/move-keys.mjs [profile…]");
  process.exit(2);
}

let failed = 0;
let to = "";
for (const profile of profiles.length ? profiles : ["default"]) {
  let cursor = process.env.KIWI_CURSOR ?? "";
  let keys = 0;
  do {
    const q = new URLSearchParams({ profile, limit: "50", ...(cursor ? { cursor } : {}) });
    const res = await fetch(`${url}/admin/move?${q}`, { method: "POST", headers: { Authorization: `Bearer ${token}` } });
    if (!res.ok) {
      console.error(`${profile}: ${res.status} ${await res.text()}`);
      process.exit(1);
    }
    const page = await res.json();
    to = page.to;
    keys += page.keys;
    for (const e of page.errors) {
      failed++;
      console.error(`${profile}: ${e.key}: ${e.error}`);
    }
    cursor = page.cursor ?? "";
    console.log(`${profile}: ${keys} keys looked at` + (cursor ? ` (cursor ${cursor})` : " — done"));
  } while (cursor);
}
if (failed) {
  console.error(`${failed} key(s) failed; fix the cause and run again before changing SHARED_TABLES.`);
  process.exit(1);
}
console.log(to === "shared" ? 'All moved: SHARED_TABLES can be "on" now.' : 'All back: SHARED_TABLES can be "off" now.');
