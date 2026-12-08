import { describe, expect, it } from "@effect/vitest";

import { createRtspDemuxer, encodeRequest, parseVideoTrack } from "./rtsp.ts";

const bytes = (text: string) => new TextEncoder().encode(text);

describe("rtsp", () => {
  it("encodes requests with a CSeq and blank-line terminator", () => {
    expect(encodeRequest("PLAY", "rtsp://cam/piercam", 3, { Session: "abc" })).toBe(
      "PLAY rtsp://cam/piercam RTSP/1.0\r\nCSeq: 3\r\nUser-Agent: MissionControl\r\nSession: abc\r\n\r\n",
    );
  });

  it("splits responses and interleaved packets that arrive in arbitrary chunks", () => {
    const demuxer = createRtspDemuxer();
    const response = bytes("RTSP/1.0 200 OK\r\nCSeq: 1\r\nContent-Length: 4\r\n\r\nv=0\n");
    const frame = Uint8Array.of(0x24, 0, 0, 3, 7, 8, 9);
    const stream = new Uint8Array([...response, ...frame]);

    const messages = [
      ...demuxer.push(stream.subarray(0, 20)),
      ...demuxer.push(stream.subarray(20, 50)),
      ...demuxer.push(stream.subarray(50)),
    ];

    expect(messages).toHaveLength(2);
    expect(messages[0]).toMatchObject({
      _tag: "Response",
      response: { status: 200, body: "v=0\n" },
    });
    expect(messages[0]?._tag === "Response" && messages[0].response.headers.get("cseq")).toBe("1");
    expect(messages[1]).toEqual({
      _tag: "Interleaved",
      channel: 0,
      payload: Uint8Array.of(7, 8, 9),
    });
  });

  it("rejects a connection that is not speaking RTSP", () => {
    expect(() => createRtspDemuxer().push(bytes("HTTP/1.1 200 OK\r\n\r\n"))).toThrow(
      /RTSP response/,
    );
  });

  it("reads the H.264 track, its parameter sets, and resolves its control URL", () => {
    const sdp = [
      "v=0",
      "a=control:*",
      "m=audio 0 RTP/AVP 0",
      "a=control:trackID=9",
      "m=video 0 RTP/AVP 96",
      "a=rtpmap:96 H264/90000",
      "a=fmtp:96 packetization-mode=1;sprop-parameter-sets=Z0LAHw==,aM48gA==",
      "a=control:trackID=0",
    ].join("\r\n");

    const track = parseVideoTrack(sdp, "rtsp://cam:8554/piercam/");

    expect(track?.encoding).toBe("H264");
    expect(track?.payloadType).toBe(96);
    expect(track?.controlUrl).toBe("rtsp://cam:8554/piercam/trackID=0");
    expect(track?.parameterSets.map((set) => Array.from(set))).toEqual([
      [0x67, 0x42, 0xc0, 0x1f],
      [0x68, 0xce, 0x3c, 0x80],
    ]);
  });

  it("keeps absolute control URLs and reports missing video", () => {
    expect(
      parseVideoTrack(
        "m=video 0 RTP/AVP 96\na=rtpmap:96 H265/90000\na=control:rtsp://other/track",
        "rtsp://cam/",
      )?.controlUrl,
    ).toBe("rtsp://other/track");
    expect(parseVideoTrack("v=0\nm=audio 0 RTP/AVP 0", "rtsp://cam/")).toBeUndefined();
  });
});
