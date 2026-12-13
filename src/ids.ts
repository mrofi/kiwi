/**
 * Version ids sort by creation time: 12 hex digits of milliseconds, then
 * 16 random hex digits so ids minted in the same millisecond never collide.
 */
export function newVersionId(now = Date.now()): string {
  const rand = crypto.getRandomValues(new Uint8Array(8));
  return now.toString(16).padStart(12, "0") + Array.from(rand, (b) => b.toString(16).padStart(2, "0")).join("");
}
