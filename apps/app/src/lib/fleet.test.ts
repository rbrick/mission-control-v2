import { describe, expect, it } from "vite-plus/test";

import { EMPTY_SESSION, fleetRigKey, nodeLabel, parseSession } from "./fleet.ts";

const server = { baseUrl: "http://homelab:3780", token: "t" };

describe("session", () => {
  it("reads the server and the last picked rig", () => {
    const raw = JSON.stringify({ server: { baseUrl: "http://homelab:3780/", token: " t " }, nodeId: "a1", rigId: "east" });
    expect(parseSession(raw)).toEqual({ server, nodeId: "a1", rigId: "east" });
  });

  it("drops a rig without its node, and starts over on anything unreadable", () => {
    expect(parseSession(JSON.stringify({ server, rigId: "east" }))).toEqual({ server, nodeId: undefined, rigId: undefined });
    expect(parseSession("{nope")).toEqual(EMPTY_SESSION);
    expect(parseSession(JSON.stringify({ server: { baseUrl: "", token: "t" } }))).toEqual(EMPTY_SESSION);
    expect(parseSession(null)).toEqual(EMPTY_SESSION);
  });

  it("names rigs fleet-wide as nodeId/rigId", () => {
    expect(fleetRigKey("a1", "east")).toBe("a1/east");
    expect(fleetRigKey("a1", undefined)).toBe("a1");
    expect(fleetRigKey(undefined, "east")).toBeUndefined();
  });

  it("labels rig PCs by host", () => {
    expect(nodeLabel("http://rig-a:3790")).toBe("rig-a");
    expect(nodeLabel("http://100.64.0.2:4000")).toBe("100.64.0.2:4000");
  });
});
