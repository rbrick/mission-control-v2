import { describe, expect, it } from "@effect/vitest";

import { codecString, createDepacketizer } from "./h264.ts";

const SPS = Uint8Array.of(0x67, 0x42, 0xc0, 0x1f, 0xaa);
const PPS = Uint8Array.of(0x68, 0xce, 0x3c, 0x80);

const rtp = (options: {
  sequence: number;
  timestamp: number;
  marker?: boolean;
  payload: ReadonlyArray<number>;
  payloadType?: number;
}) => {
  const packet = new Uint8Array(12 + options.payload.length);
  packet[0] = 0x80;
  packet[1] = (options.marker ? 0x80 : 0) | (options.payloadType ?? 96);
  packet[2] = options.sequence >> 8;
  packet[3] = options.sequence & 0xff;
  new DataView(packet.buffer).setUint32(4, options.timestamp);
  packet.set(options.payload, 12);
  return packet;
};

const nalTypes = (data: Uint8Array) => {
  const types: Array<number> = [];
  for (let index = 0; index + 4 < data.length; index++) {
    if (
      data[index] === 0 &&
      data[index + 1] === 0 &&
      data[index + 2] === 0 &&
      data[index + 3] === 1
    ) {
      types.push(data[index + 4]! & 0x1f);
    }
  }
  return types;
};

const make = () => createDepacketizer({ payloadType: 96, parameterSets: [SPS, PPS] });

describe("h264", () => {
  it("builds a WebCodecs codec string from the SPS profile bytes", () => {
    expect(codecString(SPS)).toBe("avc1.42C01F");
    expect(codecString(PPS)).toBeUndefined();
  });

  it("reassembles FU-A fragments and prepends SDP parameter sets to keyframes", () => {
    const depacketizer = make();
    expect(
      depacketizer.push(rtp({ sequence: 1, timestamp: 9000, payload: [0x7c, 0x85, 1, 2] })),
    ).toEqual([]);
    const [unit] = depacketizer.push(
      rtp({ sequence: 2, timestamp: 9000, marker: true, payload: [0x7c, 0x45, 3] }),
    );
    expect(unit?.keyframe).toBe(true);
    expect(unit?.timestamp).toBe(9000);
    expect(nalTypes(unit!.data)).toEqual([7, 8, 5]);
    expect(Array.from(unit!.data.slice(-4))).toEqual([0x65, 1, 2, 3]);
  });

  it("splits STAP-A aggregates and keeps in-band parameter sets", () => {
    const depacketizer = make();
    const [unit] = depacketizer.push(
      rtp({
        sequence: 1,
        timestamp: 0,
        marker: true,
        payload: [24, 0, 2, 0x67, 0x64, 0, 1, 0x68, 0, 2, 0x65, 9],
      }),
    );
    expect(nalTypes(unit!.data)).toEqual([7, 8, 5]);
    expect(Array.from(depacketizer.parameterSets[0]!)).toEqual([0x67, 0x64]);
  });

  it("waits for a keyframe at the start and after packet loss", () => {
    const depacketizer = make();
    expect(
      depacketizer.push(rtp({ sequence: 1, timestamp: 0, marker: true, payload: [0x41, 1] })),
    ).toEqual([]);
    expect(
      depacketizer.push(rtp({ sequence: 2, timestamp: 1, marker: true, payload: [0x65, 1] })),
    ).toHaveLength(1);
    expect(
      depacketizer.push(rtp({ sequence: 3, timestamp: 2, marker: true, payload: [0x41, 1] })),
    ).toHaveLength(1);
    // Sequence 4 is lost.
    expect(
      depacketizer.push(rtp({ sequence: 5, timestamp: 4, marker: true, payload: [0x41, 1] })),
    ).toEqual([]);
    expect(
      depacketizer.push(rtp({ sequence: 6, timestamp: 5, marker: true, payload: [0x41, 1] })),
    ).toEqual([]);
    expect(
      depacketizer.push(rtp({ sequence: 7, timestamp: 6, marker: true, payload: [0x65, 1] })),
    ).toHaveLength(1);
  });

  it("flushes on a timestamp change when the marker packet never arrives", () => {
    const depacketizer = make();
    expect(depacketizer.push(rtp({ sequence: 1, timestamp: 0, payload: [0x65, 1] }))).toEqual([]);
    const units = depacketizer.push(
      rtp({ sequence: 2, timestamp: 3000, marker: true, payload: [0x41, 2] }),
    );
    expect(units.map((unit) => unit.timestamp)).toEqual([0, 3000]);
  });

  it("ignores other payload types and malformed packets", () => {
    const depacketizer = make();
    expect(
      depacketizer.push(
        rtp({ sequence: 1, timestamp: 0, marker: true, payload: [0x65], payloadType: 97 }),
      ),
    ).toEqual([]);
    expect(depacketizer.push(Uint8Array.of(0x80, 0x60))).toEqual([]);
  });
});
