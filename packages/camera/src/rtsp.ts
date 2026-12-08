import * as Schema from "effect/Schema";

export interface RtspResponse {
  readonly status: number;
  readonly reason: string;
  /** Header names are lower-cased. */
  readonly headers: ReadonlyMap<string, string>;
  readonly body: string;
}

export type RtspMessage =
  | { readonly _tag: "Response"; readonly response: RtspResponse }
  | { readonly _tag: "Interleaved"; readonly channel: number; readonly payload: Uint8Array };

export class RtspProtocolError extends Schema.TaggedError<
  RtspProtocolError,
  { readonly brand: unique symbol }
>()("RtspProtocolError", { detail: Schema.String }) {
  override get message(): string {
    return this.detail;
  }
}

const DOLLAR = 0x24;
const MAX_HEADER_BYTES = 64 * 1024;
const textDecoder = new TextDecoder();

const headerEnd = (buffer: Uint8Array): number => {
  for (let index = 0; index + 3 < buffer.length; index++) {
    if (
      buffer[index] === 0x0d &&
      buffer[index + 1] === 0x0a &&
      buffer[index + 2] === 0x0d &&
      buffer[index + 3] === 0x0a
    ) {
      return index;
    }
  }
  return -1;
};

/** Splits one RTSP TCP connection into responses and `$`-framed interleaved RTP/RTCP packets. */
export const createRtspDemuxer = () => {
  let buffer = new Uint8Array(0);

  const take = (): RtspMessage | undefined => {
    if (buffer.length === 0) return undefined;
    if (buffer[0] === DOLLAR) {
      if (buffer.length < 4) return undefined;
      const length = (buffer[2]! << 8) | buffer[3]!;
      if (buffer.length < 4 + length) return undefined;
      const message: RtspMessage = {
        _tag: "Interleaved",
        channel: buffer[1]!,
        payload: buffer.slice(4, 4 + length),
      };
      buffer = buffer.subarray(4 + length);
      return message;
    }
    const end = headerEnd(buffer);
    if (end === -1) {
      if (buffer.length > MAX_HEADER_BYTES)
        throw new RtspProtocolError({ detail: "RTSP header too large." });
      return undefined;
    }
    const [statusLine = "", ...lines] = textDecoder.decode(buffer.subarray(0, end)).split("\r\n");
    const status = /^RTSP\/1\.\d (\d{3}) ?(.*)$/.exec(statusLine);
    if (status === null) {
      throw new RtspProtocolError({
        detail: `Expected an RTSP response, got "${statusLine.slice(0, 40)}".`,
      });
    }
    const headers = new Map<string, string>();
    for (const line of lines) {
      const colon = line.indexOf(":");
      if (colon > 0)
        headers.set(line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim());
    }
    const contentLength = Number(headers.get("content-length") ?? "0");
    if (!Number.isSafeInteger(contentLength) || contentLength < 0) {
      throw new RtspProtocolError({ detail: "Invalid RTSP Content-Length." });
    }
    const bodyStart = end + 4;
    if (buffer.length < bodyStart + contentLength) return undefined;
    const body = textDecoder.decode(buffer.subarray(bodyStart, bodyStart + contentLength));
    buffer = buffer.subarray(bodyStart + contentLength);
    return {
      _tag: "Response",
      response: { status: Number(status[1]), reason: status[2] ?? "", headers, body },
    };
  };

  return {
    push: (chunk: Uint8Array): ReadonlyArray<RtspMessage> => {
      const next = new Uint8Array(buffer.length + chunk.length);
      next.set(buffer);
      next.set(chunk, buffer.length);
      buffer = next;
      const messages: Array<RtspMessage> = [];
      for (let message = take(); message !== undefined; message = take()) messages.push(message);
      return messages;
    },
  };
};

export const encodeRequest = (
  method: "DESCRIBE" | "SETUP" | "PLAY" | "OPTIONS" | "TEARDOWN",
  url: string,
  cseq: number,
  headers: Readonly<Record<string, string>> = {},
): string =>
  [
    `${method} ${url} RTSP/1.0`,
    `CSeq: ${cseq}`,
    "User-Agent: MissionControl",
    ...Object.entries(headers).map(([name, value]) => `${name}: ${value}`),
    "",
    "",
  ].join("\r\n");

export interface VideoTrack {
  /** The SDP encoding name, upper-cased, such as `H264`. */
  readonly encoding: string;
  readonly payloadType: number;
  readonly controlUrl: string;
  /** SPS and PPS from `sprop-parameter-sets`, without start codes. */
  readonly parameterSets: ReadonlyArray<Uint8Array>;
}

const resolveControl = (base: string, control: string | undefined): string => {
  if (control === undefined || control === "*") return base;
  if (/^rtsps?:\/\//i.test(control)) return control;
  return base.endsWith("/") ? `${base}${control}` : `${base}/${control}`;
};

const decodeBase64 = (value: string): Uint8Array =>
  Uint8Array.from(atob(value), (character) => character.charCodeAt(0));

/** Reads the first video track from a DESCRIBE response. `base` is the Content-Base or request URL. */
export const parseVideoTrack = (sdp: string, base: string): VideoTrack | undefined => {
  const lines = sdp.split(/\r?\n/);
  const start = lines.findIndex((line) => line.startsWith("m=video "));
  if (start === -1) return undefined;
  const nextMedia = lines.findIndex((line, index) => index > start && line.startsWith("m="));
  const section = lines.slice(start, nextMedia === -1 ? undefined : nextMedia);
  const payloadType = Number(section[0]!.split(" ")[3]);
  if (!Number.isInteger(payloadType)) return undefined;
  const attribute = (name: string) =>
    section
      .find((line) => line.startsWith(`a=${name}:${payloadType} `))
      ?.slice(`a=${name}:${payloadType} `.length);
  const encoding = (attribute("rtpmap")?.split("/")[0] ?? "").toUpperCase();
  const sprop = attribute("fmtp")
    ?.split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith("sprop-parameter-sets="))
    ?.slice("sprop-parameter-sets=".length);
  let parameterSets: ReadonlyArray<Uint8Array> = [];
  try {
    parameterSets = sprop === undefined ? [] : sprop.split(",").filter(Boolean).map(decodeBase64);
  } catch {
    parameterSets = [];
  }
  const control = section.find((line) => line.startsWith("a=control:"))?.slice("a=control:".length);
  return {
    encoding,
    payloadType,
    controlUrl: resolveControl(base, control),
    parameterSets,
  };
};
