import { describe, expect, it } from "vitest";
import { locationHint, settings, type KiwiEnv } from "../src/config";

describe("LOCATION_HINT", () => {
  it("accepts known regions, case-insensitively", () => {
    expect(locationHint("apac")).toBe("apac");
    expect(locationHint(" WEUR ")).toBe("weur");
    expect(locationHint("apac-se")).toBe("apac-se");
  });
  it("treats empty or unknown values as no hint", () => {
    expect(locationHint("")).toBeUndefined();
    expect(locationHint(undefined)).toBeUndefined();
    expect(locationHint("jakarta")).toBeUndefined();
  });
});

describe("VERSION_OVERHEAD_BYTES", () => {
  const overhead = (v?: string) => settings({ VERSION_OVERHEAD_BYTES: v } as unknown as KiwiEnv).versionOverhead;
  it("is 0 unless set, and at most 1 MiB", () => {
    expect(overhead()).toBe(0);
    expect(overhead("512")).toBe(512);
    expect(overhead("junk")).toBe(0);
    expect(overhead("-5")).toBe(0);
    expect(overhead(String(10 * 1024 * 1024))).toBe(1024 * 1024);
  });
});
