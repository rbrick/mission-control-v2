export interface AccessUnit {
  /** RTP timestamp on the 90 kHz video clock. */
  readonly timestamp: number;
  readonly keyframe: boolean;
  /** Annex-B: each NAL unit prefixed with a 4-byte start code. */
  readonly data: Uint8Array;
}

const NAL_IDR = 5;
const NAL_SPS = 7;
const NAL_PPS = 8;
const STAP_A = 24;
const FU_A = 28;
const START_CODE = Uint8Array.of(0, 0, 0, 1);

/** `avc1.PPCCLL` from an SPS NAL unit (without start code), for WebCodecs. */
export const codecString = (sps: Uint8Array): string | undefined => {
  if (sps.length < 4 || (sps[0]! & 0x1f) !== NAL_SPS) return undefined;
  const hex = (byte: number) => byte.toString(16).padStart(2, "0").toUpperCase();
  return `avc1.${hex(sps[1]!)}${hex(sps[2]!)}${hex(sps[3]!)}`;
};

interface RtpPacket {
  readonly payloadType: number;
  readonly marker: boolean;
  readonly sequence: number;
  readonly timestamp: number;
  readonly payload: Uint8Array;
}

export const parseRtp = (packet: Uint8Array): RtpPacket | undefined => {
  if (packet.length < 12 || packet[0]! >> 6 !== 2) return undefined;
  let offset = 12 + (packet[0]! & 0x0f) * 4;
  if (packet[0]! & 0x10) {
    if (packet.length < offset + 4) return undefined;
    offset += 4 + ((packet[offset + 2]! << 8) | packet[offset + 3]!) * 4;
  }
  const end = packet[0]! & 0x20 ? packet.length - packet[packet.length - 1]! : packet.length;
  if (end <= offset) return undefined;
  return {
    payloadType: packet[1]! & 0x7f,
    marker: (packet[1]! & 0x80) !== 0,
    sequence: (packet[2]! << 8) | packet[3]!,
    timestamp: ((packet[4]! << 24) | (packet[5]! << 16) | (packet[6]! << 8) | packet[7]!) >>> 0,
    payload: packet.subarray(offset, end),
  };
};

const annexB = (nals: ReadonlyArray<Uint8Array>): Uint8Array => {
  const data = new Uint8Array(nals.reduce((total, nal) => total + 4 + nal.length, 0));
  let offset = 0;
  for (const nal of nals) {
    data.set(START_CODE, offset);
    data.set(nal, offset + 4);
    offset += 4 + nal.length;
  }
  return data;
};

/**
 * Reassembles RFC 6184 RTP packets into access units. After any packet loss it emits nothing until
 * the next keyframe, so decoders never see a frame whose references are missing. Keyframes carry
 * SPS/PPS, taken from the SDP when the camera only sends them out of band.
 */
export const createDepacketizer = (options: {
  readonly payloadType: number;
  readonly parameterSets: ReadonlyArray<Uint8Array>;
}) => {
  let parameterSets = options.parameterSets;
  let nals: Array<Uint8Array> = [];
  let timestamp: number | undefined;
  let lastSequence: number | undefined;
  let fragment: Array<Uint8Array> | undefined;
  let broken = false;
  let waitingForKeyframe = true;

  const flush = (): AccessUnit | undefined => {
    const unit = nals;
    const unitTimestamp = timestamp;
    const unitBroken = broken || fragment !== undefined;
    nals = [];
    timestamp = undefined;
    fragment = undefined;
    broken = false;
    if (unit.length === 0 || unitTimestamp === undefined) return undefined;
    if (unitBroken) {
      waitingForKeyframe = true;
      return undefined;
    }
    const types = unit.map((nal) => nal[0]! & 0x1f);
    const keyframe = types.includes(NAL_IDR);
    if (waitingForKeyframe && !keyframe) return undefined;
    waitingForKeyframe = false;
    if (types.includes(NAL_SPS)) {
      parameterSets = unit.filter((nal) => {
        const type = nal[0]! & 0x1f;
        return type === NAL_SPS || type === NAL_PPS;
      });
    }
    const withParameterSets =
      keyframe && !types.includes(NAL_SPS) ? [...parameterSets, ...unit] : unit;
    return { timestamp: unitTimestamp, keyframe, data: annexB(withParameterSets) };
  };

  return {
    get parameterSets() {
      return parameterSets;
    },
    push: (raw: Uint8Array): ReadonlyArray<AccessUnit> => {
      const packet = parseRtp(raw);
      if (packet === undefined || packet.payloadType !== options.payloadType) return [];
      const units: Array<AccessUnit> = [];
      // A lost packet may be the tail of the unit in progress or the head of this one.
      const gap = lastSequence !== undefined && packet.sequence !== ((lastSequence + 1) & 0xffff);
      if (gap) broken = true;
      if (timestamp !== undefined && packet.timestamp !== timestamp) {
        const unit = flush();
        if (unit !== undefined) units.push(unit);
      }
      if (gap) broken = true;
      lastSequence = packet.sequence;
      timestamp = packet.timestamp;

      const { payload } = packet;
      const type = payload[0]! & 0x1f;
      if (type >= 1 && type <= 23) {
        nals.push(payload.slice());
      } else if (type === STAP_A) {
        for (let offset = 1; offset + 2 <= payload.length;) {
          const size = (payload[offset]! << 8) | payload[offset + 1]!;
          offset += 2;
          if (size === 0 || offset + size > payload.length) {
            broken = true;
            break;
          }
          nals.push(payload.slice(offset, offset + size));
          offset += size;
        }
      } else if (type === FU_A && payload.length > 2) {
        const header = payload[1]!;
        if (header & 0x80) {
          if (fragment !== undefined) broken = true;
          fragment = [Uint8Array.of((payload[0]! & 0xe0) | (header & 0x1f))];
        }
        if (fragment === undefined) {
          broken = true;
        } else {
          fragment.push(payload.slice(2));
          if (header & 0x40) {
            const length = fragment.reduce((total, part) => total + part.length, 0);
            const nal = new Uint8Array(length);
            let offset = 0;
            for (const part of fragment) {
              nal.set(part, offset);
              offset += part.length;
            }
            nals.push(nal);
            fragment = undefined;
          }
        }
      } else {
        broken = true;
      }

      if (packet.marker) {
        const unit = flush();
        if (unit !== undefined) units.push(unit);
      }
      return units;
    },
  };
};
