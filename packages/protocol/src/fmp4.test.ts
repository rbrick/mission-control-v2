import { describe, expect, it } from "vite-plus/test";

import { createFmp4Muxer, splitAnnexB, spsDimensions } from "./fmp4.ts";

class BitWriter {
  readonly bits: number[] = [];
  put(value: number, count: number) {
    for (let index = count - 1; index >= 0; index--) this.bits.push((value >> index) & 1);
  }
  ue(value: number) {
    const coded = value + 1;
    const length = Math.floor(Math.log2(coded));
    this.put(0, length);
    this.put(coded, length + 1);
  }
  bytes(header: number) {
    const bits = [...this.bits, 1];
    while (bits.length % 8 !== 0) bits.push(0);
    const out = [header];
    for (let index = 0; index < bits.length; index += 8) {
      out.push(bits.slice(index, index + 8).reduce((byte, bit) => byte * 2 + bit, 0));
    }
    return Uint8Array.from(out);
  }
}

const makeSps = (input: {
  profile: number;
  widthMbs: number;
  heightMbs: number;
  cropBottom?: number;
}) => {
  const writer = new BitWriter();
  writer.put(input.profile, 8);
  writer.put(0, 8);
  writer.put(31, 8);
  writer.ue(0);
  if (input.profile === 100) {
    writer.ue(1);
    writer.ue(0);
    writer.ue(0);
    writer.put(0, 1);
    writer.put(0, 1);
  }
  writer.ue(0);
  writer.ue(0);
  writer.ue(4);
  writer.ue(1);
  writer.put(0, 1);
  writer.ue(input.widthMbs - 1);
  writer.ue(input.heightMbs - 1);
  writer.put(1, 1);
  writer.put(1, 1);
  if (input.cropBottom === undefined) writer.put(0, 1);
  else {
    writer.put(1, 1);
    writer.ue(0);
    writer.ue(0);
    writer.ue(0);
    writer.ue(input.cropBottom);
  }
  writer.put(0, 1);
  return writer.bytes(0x67);
};

const startCode = Uint8Array.of(0, 0, 0, 1);
const annexB = (...units: Uint8Array[]) => {
  const parts = units.flatMap((unit) => [startCode, unit]);
  const out = new Uint8Array(parts.reduce((size, part) => size + part.byteLength, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
};

interface Box {
  readonly type: string;
  readonly start: number;
  readonly end: number;
}
const boxes = (data: Uint8Array, start = 0, end = data.byteLength): Box[] => {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const found: Box[] = [];
  for (let offset = start; offset < end;) {
    const size = view.getUint32(offset);
    found.push({
      type: String.fromCharCode(...data.subarray(offset + 4, offset + 8)),
      start: offset,
      end: offset + size,
    });
    offset += size;
  }
  return found;
};
const child = (data: Uint8Array, parent: Box, type: string, headerBytes = 8) =>
  boxes(data, parent.start + headerBytes, parent.end).find((entry) => entry.type === type)!;

const sps720 = makeSps({ profile: 66, widthMbs: 80, heightMbs: 45 });
const pps = Uint8Array.of(0x68, 0xce, 0x3c, 0x80);
const idr = Uint8Array.of(0x65, 0x88, 0x84, 0x00, 0x21);
const slice = Uint8Array.of(0x41, 0x9a, 0x02);
const aud = Uint8Array.of(0x09, 0xf0);

describe("splitAnnexB", () => {
  it("splits 3- and 4-byte start codes without the zero before a 4-byte one", () => {
    const data = Uint8Array.of(0, 0, 0, 1, 0x67, 1, 2, 0, 0, 1, 0x68, 3, 0, 0, 0, 1, 0x65, 4);
    expect(splitAnnexB(data).map((unit) => Array.from(unit))).toEqual([
      [0x67, 1, 2],
      [0x68, 3],
      [0x65, 4],
    ]);
  });
});

describe("spsDimensions", () => {
  it("reads a baseline 720p SPS", () => {
    expect(spsDimensions(sps720)).toEqual({ width: 1280, height: 720 });
  });

  it("applies cropping on a high-profile 1080p SPS", () => {
    const sps = makeSps({ profile: 100, widthMbs: 120, heightMbs: 68, cropBottom: 4 });
    expect(spsDimensions(sps)).toEqual({ width: 1920, height: 1080 });
  });
});

describe("createFmp4Muxer", () => {
  it("waits for a keyframe with parameter sets before emitting anything", () => {
    const muxer = createFmp4Muxer();
    expect(muxer.push({ timestamp: 0, keyframe: false, data: annexB(slice) })).toEqual([]);
  });

  it("can emit the first exposure before the next frame arrives", () => {
    const muxer = createFmp4Muxer();
    expect(muxer.push({ timestamp: 0, keyframe: true, data: annexB(sps720, pps, idr) }))
      .toMatchObject([{ type: "init" }]);
    expect(muxer.flush()).toMatchObject([{ type: "media", keyframe: true }]);
    expect(muxer.flush()).toEqual([]);

    const sixtySeconds = 60 * 90_000;
    expect(muxer.push({ timestamp: sixtySeconds, keyframe: false, data: annexB(slice) }))
      .toEqual([]);
    expect(muxer.flush()).toMatchObject([{ type: "media", keyframe: false }]);
  });

  it("emits an init segment, then each frame once the next one times it", () => {
    const muxer = createFmp4Muxer();
    const first = muxer.push({
      timestamp: 1000,
      keyframe: true,
      data: annexB(aud, sps720, pps, idr),
    });
    expect(first.map((output) => output.type)).toEqual(["init"]);
    const init = first[0]!;
    expect(init.type === "init" && init.codec).toBe("avc1.42001f");
    expect(boxes(init.data).map((entry) => entry.type)).toEqual(["ftyp", "moov"]);

    const second = muxer.push({ timestamp: 4000, keyframe: false, data: annexB(slice) });
    expect(second).toHaveLength(1);
    const media = second[0]!;
    expect(media.type === "media" && media.keyframe).toBe(true);

    const data = media.data;
    const [moof, mdat] = boxes(data);
    expect([moof!.type, mdat!.type]).toEqual(["moof", "mdat"]);
    const traf = child(data, moof!, "traf");
    const tfdt = child(data, traf, "tfdt");
    const trun = child(data, traf, "trun");
    const view = new DataView(data.buffer, data.byteOffset);
    expect(view.getUint32(tfdt.start + 16)).toBe(0);
    const dataOffset = view.getUint32(trun.start + 16);
    const duration = view.getUint32(trun.start + 20);
    const size = view.getUint32(trun.start + 24);
    expect(duration).toBe(3000);
    expect(dataOffset).toBe(mdat!.start + 8 - moof!.start);
    // The sample is the IDR alone, length-prefixed; AUD, SPS and PPS live in the init segment.
    expect(
      Array.from(data.subarray(moof!.start + dataOffset, moof!.start + dataOffset + size)),
    ).toEqual([0, 0, 0, idr.byteLength, ...idr]);
  });

  it("anchors decode time at 0 on the first keyframe even after dropped pre-keyframe slices", () => {
    const muxer = createFmp4Muxer();
    expect(muxer.push({ timestamp: 90_000, keyframe: false, data: annexB(slice) })).toEqual([]);
    expect(muxer.push({ timestamp: 180_000, keyframe: false, data: annexB(slice) })).toEqual([]);
    const initOut = muxer.push({
      timestamp: 270_000,
      keyframe: true,
      data: annexB(sps720, pps, idr),
    });
    expect(initOut.map((output) => output.type)).toEqual(["init"]);
    const mediaOut = muxer.push({ timestamp: 360_000, keyframe: false, data: annexB(slice) });
    expect(mediaOut).toHaveLength(1);
    const data = mediaOut[0]!.data;
    const [moof] = boxes(data);
    const traf = child(data, moof!, "traf");
    const tfdt = child(data, traf, "tfdt");
    const view = new DataView(data.buffer, data.byteOffset);
    // First media segment must start at decodeTime 0 so MSE doesn't stall at currentTime = 0.
    expect(view.getUint32(tfdt.start + 16)).toBe(0);
  });

  it("emits a new init segment when the camera changes resolution", () => {
    const muxer = createFmp4Muxer();
    muxer.push({ timestamp: 0, keyframe: true, data: annexB(sps720, pps, idr) });
    const sps1080 = makeSps({ profile: 100, widthMbs: 120, heightMbs: 68, cropBottom: 4 });
    const outputs = muxer.push({
      timestamp: 3000,
      keyframe: true,
      data: annexB(sps1080, pps, idr),
    });
    expect(outputs.map((output) => output.type)).toEqual(["media", "init"]);
  });
});
