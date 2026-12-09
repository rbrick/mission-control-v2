import { describe, expect, it } from "vite-plus/test";

import { DEFAULT_STAGE, parseStagePref } from "./viewPrefs.ts";

describe("parseStagePref", () => {
  it("keeps a valid saved choice", () => {
    expect(parseStagePref({ mode: "split", swapped: true })).toEqual({ mode: "split", swapped: true });
  });

  it("falls back to the frame view for anything unreadable", () => {
    expect(parseStagePref(undefined)).toEqual(DEFAULT_STAGE);
    expect(parseStagePref("split")).toEqual(DEFAULT_STAGE);
    expect(parseStagePref({ mode: "pip", swapped: "yes" })).toEqual(DEFAULT_STAGE);
  });
});
