import { describe, expect, it } from "vite-plus/test";

import { addNode, EMPTY_FLEET, nodeLabel, parseFleet, removeNode } from "./fleet.ts";

const a = { baseUrl: "http://rig-a:3790", token: "ta" };
const b = { baseUrl: "http://rig-b:3790", token: "tb" };

describe("fleet", () => {
  it("upgrades the single saved connection from older builds", () => {
    expect(parseFleet(null, JSON.stringify({ baseUrl: "http://rig-a:3790/", token: " ta " }))).toEqual({
      nodes: [a],
      activeBaseUrl: a.baseUrl,
    });
  });

  it("prefers the fleet over the legacy key and repairs a missing active node", () => {
    const raw = JSON.stringify({ nodes: [a, b, { baseUrl: "" }], activeBaseUrl: "http://gone" });
    expect(parseFleet(raw, JSON.stringify(b))).toEqual({ nodes: [a, b], activeBaseUrl: a.baseUrl });
  });

  it("remembers the last rig only while its node is still the active one", () => {
    const raw = JSON.stringify({ nodes: [a, b], activeBaseUrl: b.baseUrl, activeRigId: "east" });
    expect(parseFleet(raw, null).activeRigId).toBe("east");
    const stale = JSON.stringify({ nodes: [a], activeBaseUrl: b.baseUrl, activeRigId: "east" });
    expect(parseFleet(stale, null).activeRigId).toBeUndefined();
  });

  it("starts empty on corrupt storage", () => {
    expect(parseFleet("{nope", null)).toEqual(EMPTY_FLEET);
  });

  it("adds nodes, re-pairing replaces the token without duplicating", () => {
    const fleet = addNode(addNode(EMPTY_FLEET, a), b);
    expect(fleet).toEqual({ nodes: [a, b], activeBaseUrl: b.baseUrl });
    const repaired = addNode(fleet, { baseUrl: "http://rig-a:3790/", token: "new" });
    expect(repaired.nodes).toEqual([{ ...a, token: "new" }, b]);
    expect(repaired.activeBaseUrl).toBe(a.baseUrl);
  });

  it("removing the active node falls back to another", () => {
    const fleet = addNode(addNode(EMPTY_FLEET, a), b);
    expect(removeNode(fleet, b.baseUrl)).toEqual({ nodes: [a], activeBaseUrl: a.baseUrl });
    expect(removeNode(fleet, a.baseUrl)).toEqual({ nodes: [b], activeBaseUrl: b.baseUrl });
    expect(removeNode(removeNode(fleet, a.baseUrl), b.baseUrl)).toEqual(EMPTY_FLEET);
  });

  it("labels nodes by host", () => {
    expect(nodeLabel("http://rig-a:3790")).toBe("rig-a");
    expect(nodeLabel("http://100.64.0.2:4000")).toBe("100.64.0.2:4000");
  });
});
