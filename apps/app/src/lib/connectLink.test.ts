import { describe, expect, it } from "vite-plus/test";

import { parseConnectHash, parsePastedConnectString } from "./connectLink.ts";

describe("one-click connect link parsing", () => {
  it("parses #token= against fallbackOrigin or explicit #url=", () => {
    expect(parseConnectHash("#token=abc%2B%2F%3D123", "http://127.0.0.1:3790")).toEqual({
      baseUrl: "http://127.0.0.1:3790",
      token: "abc+/=123",
    });

    expect(
      parseConnectHash(
        "#url=https://rig.tailnet.ts.net:3790/&token=tok-99",
        "http://127.0.0.1:3790",
      ),
    ).toEqual({
      baseUrl: "https://rig.tailnet.ts.net:3790",
      token: "tok-99",
    });

    expect(parseConnectHash("#other=1", "http://127.0.0.1:3790")).toBeNull();
    expect(parseConnectHash("#token=", "http://127.0.0.1:3790")).toBeNull();
    expect(parseConnectHash("#token=abc")).toBeNull();
  });

  it("parses full pasted http/https connect URLs with hash token", () => {
    expect(parsePastedConnectString("http://192.168.1.42:3790/#token=secret-1")).toEqual({
      baseUrl: "http://192.168.1.42:3790",
      token: "secret-1",
    });

    expect(parsePastedConnectString("  https://myrig.ts.net:8443/app/#token=tok%202  ")).toEqual({
      baseUrl: "https://myrig.ts.net:8443/app",
      token: "tok 2",
    });

    expect(parsePastedConnectString("plain-token-string")).toBeNull();
    expect(parsePastedConnectString("http://192.168.1.42:3790")).toBeNull();
  });
});
