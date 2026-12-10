import { describe, expect, it } from "vite-plus/test";

import { formatVersion, isOlder } from "./version.ts";

describe("isOlder", () => {
  it("compares releases numerically", () => {
    expect(isOlder("0.1.9", "0.1.21")).toBe(true);
    expect(isOlder("v0.1.21", "0.1.21")).toBe(false);
    expect(isOlder("0.2.0", "0.1.30")).toBe(false);
  });

  it("never flags what it can't read", () => {
    expect(isOlder(undefined, "0.1.21")).toBe(false);
    expect(isOlder("0.1.0", "dev")).toBe(false);
  });
});

describe("formatVersion", () => {
  it("prefixes one v", () => {
    expect(formatVersion("0.1.21")).toBe("v0.1.21");
    expect(formatVersion("v0.1.21")).toBe("v0.1.21");
    expect(formatVersion(null, "Development build")).toBe("Development build");
  });
});
