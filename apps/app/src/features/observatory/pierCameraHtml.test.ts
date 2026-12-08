import { describe, expect, it } from "vite-plus/test";

import { buildPierCameraHtml, parsePierCameraMessage, uint8ArrayToBase64 } from "./pierCameraHtml.ts";

describe("pierCameraHtml", () => {
  it("encodes Uint8Array to base64 accurately for all padding cases", () => {
    expect(uint8ArrayToBase64(Uint8Array.of())).toBe("");
    expect(uint8ArrayToBase64(Uint8Array.of(0x4d))).toBe("TQ==");
    expect(uint8ArrayToBase64(Uint8Array.of(0x4d, 0x61))).toBe("TWE=");
    expect(uint8ArrayToBase64(Uint8Array.of(0x4d, 0x61, 0x6e))).toBe("TWFu");
    expect(uint8ArrayToBase64(Uint8Array.of(0, 0xff, 0x10, 0xab))).toBe("AP8Qqw==");
  });

  it("parses valid WebView status messages and rejects malformed ones", () => {
    expect(parsePierCameraMessage('{"type":"ready"}')).toEqual({ type: "ready" });
    expect(parsePierCameraMessage('{"type":"state","state":"streaming"}')).toEqual({
      type: "state",
      state: "streaming",
    });
    expect(parsePierCameraMessage('{"type":"state","state":"unsupported"}')).toEqual({
      type: "state",
      state: "unsupported",
    });
    expect(parsePierCameraMessage('{"type":"state","state":"unknown"}')).toBeNull();
    expect(parsePierCameraMessage("not-json")).toBeNull();
  });

  it("generates self-contained MSE HTML with sanitized background", () => {
    const html = buildPierCameraHtml("#111111");
    expect(html).toContain("window.__mcPushSegment");
    expect(html).toContain("background: #111111;");
    expect(buildPierCameraHtml("invalid;alert(1)").includes("alert(1)")).toBe(false);
  });
});
