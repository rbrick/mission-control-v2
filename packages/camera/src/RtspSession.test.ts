import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Socket from "effect/socket/Socket";

import * as RtspSession from "./RtspSession.ts";

const SDP = [
  "v=0",
  "m=video 0 RTP/AVP 96",
  "a=rtpmap:96 H264/90000",
  "a=fmtp:96 packetization-mode=1;sprop-parameter-sets=Z0LAHw==,aM48gA==",
  "a=control:trackID=0",
].join("\r\n");

const respond = (cseq: string, status: string, headers: Record<string, string> = {}, body = "") =>
  new TextEncoder().encode(
    [
      `RTSP/1.0 ${status}`,
      `CSeq: ${cseq}`,
      ...Object.entries(headers).map(([name, value]) => `${name}: ${value}`),
      `Content-Length: ${new TextEncoder().encode(body).length}`,
      "",
      body,
    ].join("\r\n"),
  );

const interleaved = (rtp: ReadonlyArray<number>) =>
  Uint8Array.of(0x24, 0, rtp.length >> 8, rtp.length & 0xff, ...rtp);

const idrPacket = [0x80, 0xe0, 0, 1, 0, 0, 0x23, 0x28, 0, 0, 0, 1, 0x65, 0x88];

/** A scripted camera: each request gets its response, and PLAY starts one keyframe. */
const fakeCamera = (overrides: { readonly describe?: string } = {}) =>
  Effect.gen(function* () {
    const incoming = yield* Queue.unbounded<Uint8Array>();
    const requests: Array<string> = [];
    const socket = Socket.make({
      reader: Effect.succeed({
        pull: Queue.take(incoming).pipe(Effect.map((chunk) => [chunk] as const)),
        upgrade: () => Effect.void,
      }),
      writer: Effect.succeed({
        write: (chunk) =>
          Effect.gen(function* () {
            const text =
              typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk as Uint8Array);
            requests.push(text);
            const [method = ""] = text.split(" ");
            const cseq = /CSeq: (\d+)/.exec(text)?.[1] ?? "0";
            if (method === "DESCRIBE") {
              yield* Queue.offer(
                incoming,
                overrides.describe === undefined
                  ? respond(cseq, "200 OK", { "Content-Base": "rtsp://cam:8554/piercam/" }, SDP)
                  : respond(cseq, overrides.describe),
              );
            } else if (method === "SETUP") {
              yield* Queue.offer(incoming, respond(cseq, "200 OK", { Session: "s1;timeout=60" }));
            } else if (method === "PLAY") {
              const reply = respond(cseq, "200 OK", { Session: "s1" });
              yield* Queue.offer(incoming, new Uint8Array([...reply, ...interleaved(idrPacket)]));
            }
          }),
        writeAll: () => Effect.void,
      }),
    });
    return { socket, requests };
  });

describe("RtspSession", () => {
  it.effect("probes with DESCRIBE only and reports the codec from the SDP", () =>
    Effect.gen(function* () {
      const camera = yield* fakeCamera();
      const description = yield* RtspSession.probe(
        "rtsp://user:secret@cam:8554/piercam",
        camera.socket,
      );

      expect(description).toEqual({ codec: "avc1.42C01F" });
      expect(camera.requests.map((request) => request.split(" ")[0])).toEqual(["DESCRIBE"]);
      expect(camera.requests[0]).toContain("DESCRIBE rtsp://cam:8554/piercam RTSP/1.0");
      expect(camera.requests.join("")).not.toContain("secret");
    }).pipe(Effect.scoped),
  );

  it.effect("plays over interleaved TCP and yields keyframes with parameter sets", () =>
    Effect.gen(function* () {
      const camera = yield* fakeCamera();
      const session = yield* RtspSession.play("rtsp://cam:8554/piercam", camera.socket);
      const [unit] = yield* session.next;

      expect(camera.requests.map((request) => request.split(" ")[0])).toEqual([
        "DESCRIBE",
        "SETUP",
        "PLAY",
      ]);
      expect(camera.requests[1]).toContain("SETUP rtsp://cam:8554/piercam/trackID=0 RTSP/1.0");
      expect(camera.requests[1]).toContain("Transport: RTP/AVP/TCP;unicast;interleaved=0-1");
      expect(camera.requests[2]).toContain("Session: s1\r\n");
      expect(unit?.keyframe).toBe(true);
      expect(Array.from(unit!.data.subarray(0, 5))).toEqual([0, 0, 0, 1, 0x67]);
    }).pipe(Effect.scoped),
  );

  it.effect("reports a camera that wants a login", () =>
    Effect.gen(function* () {
      const camera = yield* fakeCamera({ describe: "401 Unauthorized" });
      const error = yield* RtspSession.probe("rtsp://cam/piercam", camera.socket).pipe(Effect.flip);

      expect(error.reason).toBe("authRequired");
    }).pipe(Effect.scoped),
  );
});
