import { OBSERVATORY_CAMERA_TIMESCALE, type ObservatoryCameraFrame } from "./observatory.ts";

/**
 * Packages the pier camera's Annex-B H.264 access units as fragmented MP4 for Media Source
 * Extensions. Unlike WebCodecs, MSE also works on plain-HTTP pages, such as a rig reached by
 * its Tailscale IP.
 */

const NAL_SPS = 7;
const NAL_PPS = 8;
const NAL_AUD = 9;
/** Used for a frame whose successor never arrives in time to measure it: 30 fps. */
const FALLBACK_DURATION = OBSERVATORY_CAMERA_TIMESCALE / 30;

export type Fmp4Output =
  | { readonly type: "init"; readonly codec: string; readonly data: Uint8Array<ArrayBuffer> }
  | { readonly type: "media"; readonly keyframe: boolean; readonly data: Uint8Array<ArrayBuffer> };

const concat = (parts: ReadonlyArray<Uint8Array>): Uint8Array<ArrayBuffer> => {
  const out = new Uint8Array(parts.reduce((size, part) => size + part.byteLength, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
};
const u8 = (...bytes: number[]) => Uint8Array.from(bytes);
const u16 = (value: number) => u8((value >>> 8) & 0xff, value & 0xff);
const u32 = (value: number) =>
  u8((value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff);
const u64 = (value: number) => concat([u32(Math.floor(value / 0x1_0000_0000)), u32(value >>> 0)]);
const ascii = (text: string) => Uint8Array.from(text, (char) => char.charCodeAt(0));
const zeros = (count: number) => new Uint8Array(count);

const box = (type: string, ...payload: ReadonlyArray<Uint8Array>) =>
  concat([u32(payload.reduce((size, part) => size + part.byteLength, 8)), ascii(type), ...payload]);
const fullBox = (
  type: string,
  version: number,
  flags: number,
  ...payload: ReadonlyArray<Uint8Array>
) => box(type, u8(version, (flags >>> 16) & 0xff, (flags >>> 8) & 0xff, flags & 0xff), ...payload);

const UNITY_MATRIX = concat([0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000].map(u32));

/** NAL units without start codes; a zero byte before a 4-byte start code is not part of the unit. */
export const splitAnnexB = (data: Uint8Array): Uint8Array[] => {
  const units: Uint8Array[] = [];
  let start = -1;
  const close = (end: number) => {
    while (end > start && data[end - 1] === 0) end--;
    if (end > start) units.push(data.subarray(start, end));
  };
  let index = 0;
  while (index + 2 < data.length) {
    if (data[index] === 0 && data[index + 1] === 0 && data[index + 2] === 1) {
      if (start >= 0) close(index);
      index += 3;
      start = index;
    } else index++;
  }
  if (start >= 0) close(data.length);
  return units;
};

class BitReader {
  readonly #bytes: Uint8Array;
  #bit = 0;
  constructor(nal: Uint8Array) {
    // Drop emulation-prevention bytes (00 00 03 -> 00 00) so the SPS fields read in order.
    const bytes: number[] = [];
    for (let index = 0; index < nal.length; index++) {
      if (index >= 2 && nal[index] === 3 && nal[index - 1] === 0 && nal[index - 2] === 0) continue;
      bytes.push(nal[index]!);
    }
    this.#bytes = Uint8Array.from(bytes);
  }
  bit() {
    const byte = this.#bytes[this.#bit >> 3];
    if (byte === undefined) throw new Error("SPS ended early");
    const value = (byte >> (7 - (this.#bit & 7))) & 1;
    this.#bit++;
    return value;
  }
  bits(count: number) {
    let value = 0;
    for (let index = 0; index < count; index++) value = value * 2 + this.bit();
    return value;
  }
  ue() {
    let zeros = 0;
    while (this.bit() === 0) zeros++;
    return 2 ** zeros - 1 + this.bits(zeros);
  }
  se() {
    const value = this.ue();
    return value % 2 === 0 ? -(value / 2) : (value + 1) / 2;
  }
}

const HIGH_PROFILES = new Set([100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135]);

/** Display size from an SPS NAL unit (without start code), after cropping. */
export const spsDimensions = (sps: Uint8Array): { width: number; height: number } | undefined => {
  try {
    const reader = new BitReader(sps.subarray(1));
    const profile = reader.bits(8);
    reader.bits(16);
    reader.ue();
    let chroma = 1;
    if (HIGH_PROFILES.has(profile)) {
      chroma = reader.ue();
      if (chroma === 3) reader.bit();
      reader.ue();
      reader.ue();
      reader.bit();
      if (reader.bit()) {
        for (let list = 0; list < (chroma === 3 ? 12 : 8); list++) {
          if (!reader.bit()) continue;
          let last = 8;
          let next = 8;
          for (let index = 0; index < (list < 6 ? 16 : 64); index++) {
            if (next !== 0) next = (last + reader.se() + 256) % 256;
            if (next !== 0) last = next;
          }
        }
      }
    }
    reader.ue();
    const pocType = reader.ue();
    if (pocType === 0) reader.ue();
    else if (pocType === 1) {
      reader.bit();
      reader.se();
      reader.se();
      const cycle = reader.ue();
      for (let index = 0; index < cycle; index++) reader.se();
    }
    reader.ue();
    reader.bit();
    const widthMbs = reader.ue() + 1;
    const heightMapUnits = reader.ue() + 1;
    const frameMbsOnly = reader.bit();
    if (!frameMbsOnly) reader.bit();
    reader.bit();
    let [left, right, top, bottom] = [0, 0, 0, 0];
    if (reader.bit())
      [left, right, top, bottom] = [reader.ue(), reader.ue(), reader.ue(), reader.ue()];
    const cropX = chroma === 1 || chroma === 2 ? 2 : 1;
    const cropY = (chroma === 1 ? 2 : 1) * (2 - frameMbsOnly);
    return {
      width: widthMbs * 16 - (left + right) * cropX,
      height: (2 - frameMbsOnly) * heightMapUnits * 16 - (top + bottom) * cropY,
    };
  } catch {
    return undefined;
  }
};

const hex = (byte: number) => byte.toString(16).padStart(2, "0");

const initSegment = (sps: Uint8Array, pps: Uint8Array, width: number, height: number) => {
  const avcC = box(
    "avcC",
    u8(1, sps[1]!, sps[2]!, sps[3]!, 0xff, 0xe1),
    u16(sps.byteLength),
    sps,
    u8(1),
    u16(pps.byteLength),
    pps,
  );
  const avc1 = box(
    "avc1",
    zeros(6),
    u16(1),
    zeros(16),
    u16(width),
    u16(height),
    u32(0x480000),
    u32(0x480000),
    zeros(4),
    u16(1),
    zeros(32),
    u16(0x18),
    u16(0xffff),
    avcC,
  );
  const stbl = box(
    "stbl",
    fullBox("stsd", 0, 0, u32(1), avc1),
    fullBox("stts", 0, 0, u32(0)),
    fullBox("stsc", 0, 0, u32(0)),
    fullBox("stsz", 0, 0, u32(0), u32(0)),
    fullBox("stco", 0, 0, u32(0)),
  );
  const minf = box(
    "minf",
    fullBox("vmhd", 0, 1, zeros(8)),
    box("dinf", fullBox("dref", 0, 0, u32(1), fullBox("url ", 0, 1))),
    stbl,
  );
  const mdia = box(
    "mdia",
    fullBox(
      "mdhd",
      0,
      0,
      u32(0),
      u32(0),
      u32(OBSERVATORY_CAMERA_TIMESCALE),
      u32(0),
      u16(0x55c4),
      u16(0),
    ),
    fullBox("hdlr", 0, 0, u32(0), ascii("vide"), zeros(12), ascii("Pier camera\0")),
    minf,
  );
  const trak = box(
    "trak",
    fullBox(
      "tkhd",
      0,
      3,
      u32(0),
      u32(0),
      u32(1),
      u32(0),
      u32(0),
      zeros(8),
      u16(0),
      u16(0),
      u16(0),
      u16(0),
      UNITY_MATRIX,
      u32(width * 0x10000),
      u32(height * 0x10000),
    ),
    mdia,
  );
  const moov = box(
    "moov",
    fullBox(
      "mvhd",
      0,
      0,
      u32(0),
      u32(0),
      u32(OBSERVATORY_CAMERA_TIMESCALE),
      u32(0),
      u32(0x10000),
      u16(0x100),
      zeros(10),
      UNITY_MATRIX,
      zeros(24),
      u32(2),
    ),
    trak,
    box("mvex", fullBox("trex", 0, 0, u32(1), u32(1), u32(0), u32(0), u32(0))),
  );
  return concat([box("ftyp", ascii("isom"), u32(0x200), ascii("isomiso6avc1mp41")), moov]);
};

const mediaSegment = (
  sequence: number,
  decodeTime: number,
  duration: number,
  keyframe: boolean,
  sample: Uint8Array,
) => {
  const moof = (dataOffset: number) =>
    box(
      "moof",
      fullBox("mfhd", 0, 0, u32(sequence)),
      box(
        "traf",
        fullBox("tfhd", 0, 0x020000, u32(1)),
        fullBox("tfdt", 1, 0, u64(decodeTime)),
        fullBox(
          "trun",
          0,
          0x000701,
          u32(1),
          u32(dataOffset),
          u32(duration),
          u32(sample.byteLength),
          u32(keyframe ? 0x02000000 : 0x01010000),
        ),
      ),
    );
  const header = moof(moof(0).byteLength + 8);
  return concat([header, box("mdat", sample)]);
};

const sameBytes = (left: Uint8Array | undefined, right: Uint8Array) =>
  left !== undefined &&
  left.byteLength === right.byteLength &&
  left.every((byte, index) => byte === right[index]);

/**
 * Feed it frames in order; each push returns what to append to the SourceBuffer. A frame is
 * held until the next one arrives so its duration is known, costing one frame of latency.
 */
export const createFmp4Muxer = () => {
  let sps: Uint8Array | undefined;
  let pps: Uint8Array | undefined;
  let initialized = false;
  let sequence = 1;
  let firstTimestamp: number | undefined;
  let previousTimestamp: number | undefined;
  let wrapOffset = 0;
  let held: { time: number; keyframe: boolean; sample: Uint8Array } | undefined;

  const decodeTime = (timestamp: number) => {
    if (
      previousTimestamp !== undefined &&
      previousTimestamp > 0xc0000000 &&
      timestamp < 0x40000000
    ) {
      wrapOffset += 0x1_0000_0000;
    }
    previousTimestamp = timestamp;
    const extended = wrapOffset + timestamp;
    firstTimestamp ??= extended;
    return extended - firstTimestamp;
  };

  const flush = (nextTime: number | undefined): Fmp4Output[] => {
    if (held === undefined) return [];
    const duration =
      nextTime !== undefined && nextTime > held.time ? nextTime - held.time : FALLBACK_DURATION;
    const output: Fmp4Output = {
      type: "media",
      keyframe: held.keyframe,
      data: mediaSegment(sequence++, held.time, duration, held.keyframe, held.sample),
    };
    held = undefined;
    return [output];
  };

  return {
    // Slow cameras may take another exposure before sending the next timestamp.
    flush: () => flush(undefined),
    push(frame: ObservatoryCameraFrame): Fmp4Output[] {
      const outputs: Fmp4Output[] = [];
      const samples: Uint8Array[] = [];
      let parametersChanged = false;
      for (const nal of splitAnnexB(frame.data)) {
        const type = nal[0]! & 0x1f;
        if (type === NAL_SPS) {
          if (!sameBytes(sps, nal)) parametersChanged = true;
          sps = nal.slice();
        } else if (type === NAL_PPS) {
          if (!sameBytes(pps, nal)) parametersChanged = true;
          pps = nal.slice();
        } else if (type !== NAL_AUD) {
          samples.push(u32(nal.byteLength), nal);
        }
      }
      if (!initialized) {
        if (!frame.keyframe || sps === undefined || pps === undefined) return outputs;
        const size = spsDimensions(sps);
        if (size === undefined) return outputs;
        outputs.push({
          type: "init",
          codec: `avc1.${hex(sps[1]!)}${hex(sps[2]!)}${hex(sps[3]!)}`,
          data: initSegment(sps, pps, size.width, size.height),
        });
        initialized = true;
      } else if (parametersChanged && frame.keyframe && sps !== undefined && pps !== undefined) {
        const size = spsDimensions(sps);
        if (size !== undefined) {
          const time = decodeTime(frame.timestamp);
          outputs.push(...flush(time));
          outputs.push({
            type: "init",
            codec: `avc1.${hex(sps[1]!)}${hex(sps[2]!)}${hex(sps[3]!)}`,
            data: initSegment(sps, pps, size.width, size.height),
          });
          if (samples.length > 0) held = { time, keyframe: frame.keyframe, sample: concat(samples) };
          return outputs;
        }
      }
      if (samples.length === 0) return outputs;
      const time = decodeTime(frame.timestamp);
      outputs.push(...flush(time));
      held = { time, keyframe: frame.keyframe, sample: concat(samples) };
      return outputs;
    },
  };
};
