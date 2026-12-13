import { describe, expect, it } from "vitest";
import { locationHint } from "../src/config";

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
