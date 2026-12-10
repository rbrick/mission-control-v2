import { describe, expect, it } from "vite-plus/test";

import { parseDesktopShellState } from "./desktopShell.ts";

describe("parseDesktopShellState", () => {
  it("reads the state the desktop app sends", () => {
    expect(parseDesktopShellState({ version: "0.1.22", autoUpdate: false, canUpdate: true })).toEqual({
      version: "0.1.22",
      autoUpdate: false,
      canUpdate: true,
    });
  });

  it("treats a missing canUpdate as supported", () => {
    expect(parseDesktopShellState({ version: "0.1.22", autoUpdate: true })?.canUpdate).toBe(true);
  });

  it("rejects anything else", () => {
    expect(parseDesktopShellState(null)).toBeNull();
    expect(parseDesktopShellState({ version: 1, autoUpdate: true })).toBeNull();
    expect(parseDesktopShellState({ version: "0.1.22" })).toBeNull();
  });
});
