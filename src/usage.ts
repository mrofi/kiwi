import { DurableObject } from "cloudflare:workers";
import type { KiwiEnv } from "./config";

export type Reservation = { ok: true } | { ok: false; used: number; limit: number };

/**
 * Storage used by one API key owner: the plaintext bytes of
 * every version it keeps (history and deleted keys still in retention
 * included), across all its keys. One object per owner.
 *
 * A write reserves its size before uploading, so parallel writes can't
 * overshoot the limit together; the key's object then commits the
 * reservation, or releases it if the write fails. Methods never await, so
 * each one runs on its own.
 */
export class UsageObject extends DurableObject<KiwiEnv> {
  /** In memory only: in-flight writes. Lost on eviction, which only frees room early. */
  private reserved = 0;

  private get used(): number {
    return this.ctx.storage.kv.get<number>("used") ?? 0;
  }

  reserve(bytes: number, limit: number | null): Reservation {
    const used = this.used;
    if (limit !== null && used + this.reserved + bytes > limit) return { ok: false, used, limit };
    this.reserved += bytes;
    return { ok: true };
  }

  commit(bytes: number): void {
    this.reserved = Math.max(0, this.reserved - bytes);
    this.ctx.storage.kv.put("used", this.used + bytes);
  }

  release(bytes: number): void {
    this.reserved = Math.max(0, this.reserved - bytes);
  }

  /**
   * Many writes at once, from a shared table: ends reservations of `released`
   * bytes and changes what is stored by `added` (negative when more was
   * removed). One row however many writes it covers.
   */
  settle(added: number, released: number): void {
    this.reserved = Math.max(0, this.reserved - released);
    if (added !== 0) this.ctx.storage.kv.put("used", Math.max(0, this.used + added));
  }

  /** Versions removed (pruned, or purged after deletion). */
  credit(bytes: number): void {
    if (bytes > 0) this.ctx.storage.kv.put("used", Math.max(0, this.used - bytes));
  }

  usage(): { used: number; reserved: number } {
    return { used: this.used, reserved: this.reserved };
  }
}
