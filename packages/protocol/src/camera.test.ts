import { describe, expect, it, vi } from "@effect/vitest";

import { observatoryCameraStreamUrl, openObservatoryCameraSocket } from "./camera.ts";
import { encodeObservatoryCameraFrame, OBSERVATORY_CAMERA_TIMESCALE } from "./observatory.ts";

class FakeSocket extends EventTarget {
  binaryType = "blob";
  readonly close = vi.fn();
}

describe("observatory camera client", () => {
  it("builds direct stream URLs with short-lived wsTicket and rig id", () => {
    expect(
      observatoryCameraStreamUrl({
        baseUrl: "https://observatory.example",
        wsTicket: "ticket-123",
        rigId: "indi-1",
      }),
    ).toBe("wss://observatory.example/ws/observatory/camera?wsTicket=ticket-123&rig=indi-1");
  });

  it("decodes metadata and binary frames", () => {
    const socket = new FakeSocket();
    const events: unknown[] = [];
    openObservatoryCameraSocket({
      url: "ws://camera",
      signal: new AbortController().signal,
      onEvent: (event) => events.push(event),
      createSocket: () => socket as unknown as WebSocket,
    });
    socket.dispatchEvent(
      new MessageEvent("message", {
        data: JSON.stringify({
          type: "ready",
          version: 1,
          codec: "avc1.42C01F",
          timescale: OBSERVATORY_CAMERA_TIMESCALE,
        }),
      }),
    );
    const encoded = encodeObservatoryCameraFrame({
      timestamp: 3_000,
      keyframe: true,
      data: Uint8Array.of(0, 0, 0, 1, 0x65),
    });
    socket.dispatchEvent(new MessageEvent("message", { data: encoded.buffer }));
    expect(events).toMatchObject([
      { type: "ready", value: { codec: "avc1.42C01F" } },
      { type: "frame", value: { timestamp: 3_000, keyframe: true } },
    ]);
  });
});
