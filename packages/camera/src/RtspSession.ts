import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import type * as Socket from "effect/socket/Socket";

import { type AccessUnit, codecString, createDepacketizer } from "./h264.ts";
import {
  createRtspDemuxer,
  encodeRequest,
  parseVideoTrack,
  RtspProtocolError,
  type RtspMessage,
  type RtspResponse,
} from "./rtsp.ts";

export class PierCameraError extends Schema.TaggedError<
  PierCameraError,
  { readonly brand: unique symbol }
>()("PierCameraError", {
  detail: Schema.String,
  reason: Schema.Literals(["unreachable", "authRequired", "unsupported", "protocol", "timeout"]),
}) {
  override get message(): string {
    return this.detail;
  }
}

export interface CameraDescription {
  /** WebCodecs codec string, such as `avc1.42C01F`; undefined until the camera sends its SPS. */
  readonly codec: string | undefined;
}

const isRtspProtocolError = Schema.is(RtspProtocolError);
const RESPONSE_TIMEOUT = "5 seconds";
// RTSP sessions default to a 60 second timeout; servers that ignore TCP liveness need a request.
const KEEPALIVE_INTERVAL = "25 seconds";
const RTP_CHANNEL = 0;

/** Strips credentials so they never appear in request lines or errors. */
const requestUrl = (url: string): string => {
  const parsed = new URL(url);
  parsed.username = "";
  parsed.password = "";
  return parsed.toString();
};

const connect = Effect.fnUntraced(function* (socket: Socket.Socket) {
  const reader = yield* socket.reader.pipe(
    Effect.mapError(
      () => new PierCameraError({ reason: "unreachable", detail: "Pier camera is unreachable." }),
    ),
  );
  const writer = yield* socket.writer;
  const demuxer = createRtspDemuxer();
  const pending: Array<RtspMessage> = [];
  let cseq = 0;

  const pull = reader.pull.pipe(
    Effect.mapError(
      () => new PierCameraError({ reason: "unreachable", detail: "Pier camera disconnected." }),
    ),
    Effect.flatMap((chunks) =>
      Effect.try({
        try: () => {
          for (const chunk of chunks) {
            pending.push(
              ...demuxer.push(typeof chunk === "string" ? new TextEncoder().encode(chunk) : chunk),
            );
          }
        },
        catch: (cause) =>
          new PierCameraError({
            reason: "protocol",
            detail: isRtspProtocolError(cause) ? cause.detail : "Pier camera sent invalid RTSP.",
          }),
      }),
    ),
  );

  const write = (text: string) =>
    writer
      .write(new TextEncoder().encode(text))
      .pipe(
        Effect.mapError(
          () => new PierCameraError({ reason: "unreachable", detail: "Pier camera disconnected." }),
        ),
      );

  const request = Effect.fnUntraced(function* (
    method: "DESCRIBE" | "SETUP" | "PLAY",
    url: string,
    headers: Readonly<Record<string, string>> = {},
  ) {
    const sequence = ++cseq;
    yield* write(encodeRequest(method, url, sequence, headers));
    const response = yield* Effect.gen(function* () {
      while (true) {
        const index = pending.findIndex(
          (message) =>
            message._tag === "Response" &&
            message.response.headers.get("cseq") === String(sequence),
        );
        if (index !== -1) {
          return (pending.splice(index, 1)[0] as { readonly response: RtspResponse }).response;
        }
        yield* pull;
      }
    }).pipe(
      Effect.timeoutOrElse({
        duration: RESPONSE_TIMEOUT,
        orElse: () =>
          Effect.fail(
            new PierCameraError({
              reason: "timeout",
              detail: `Pier camera did not answer ${method}.`,
            }),
          ),
      }),
    );
    if (response.status === 401) {
      return yield* new PierCameraError({
        reason: "authRequired",
        detail: "Pier camera requires a login, which Mission Control does not support yet.",
      });
    }
    if (response.status < 200 || response.status > 299) {
      return yield* new PierCameraError({
        reason: "protocol",
        detail: `Pier camera refused ${method}: ${response.status} ${response.reason}`.trim(),
      });
    }
    return response;
  });

  return { pull, pending, write, request, nextCseq: () => ++cseq };
});

const describeTrack = Effect.fnUntraced(function* (
  connection: Effect.Success<ReturnType<typeof connect>>,
  url: string,
) {
  const response = yield* connection.request("DESCRIBE", url, { Accept: "application/sdp" });
  const base =
    response.headers.get("content-base") ?? response.headers.get("content-location") ?? url;
  const track = parseVideoTrack(response.body, base);
  if (track === undefined) {
    return yield* new PierCameraError({
      reason: "unsupported",
      detail: "Pier camera offers no video track.",
    });
  }
  if (track.encoding !== "H264") {
    return yield* new PierCameraError({
      reason: "unsupported",
      detail: `Pier camera streams ${track.encoding || "an unknown codec"}; Mission Control plays H.264 only.`,
    });
  }
  return track;
});

const describeFrom = (parameterSets: ReadonlyArray<Uint8Array>): CameraDescription => {
  const sps = parameterSets.find((nal) => (nal[0]! & 0x1f) === 7);
  return { codec: sps === undefined ? undefined : codecString(sps) };
};

/** A health check that never starts playback, so the camera does not begin encoding. */
export const probe = Effect.fn("PierCamera.probe")(function* (url: string, socket: Socket.Socket) {
  const connection = yield* connect(socket);
  const track = yield* describeTrack(connection, requestUrl(url));
  return describeFrom(track.parameterSets);
});

/**
 * Plays the camera's video over the RTSP connection itself (interleaved RTP), which crosses NAT and
 * tailnets where UDP would not. `next` yields access units; the session ends with its scope.
 */
export const play = Effect.fn("PierCamera.play")(function* (
  url: string,
  socket: Socket.Socket,
): Effect.fn.Return<
  {
    readonly description: () => CameraDescription;
    readonly next: Effect.Effect<ReadonlyArray<AccessUnit>, PierCameraError>;
  },
  PierCameraError,
  Scope.Scope
> {
  const connection = yield* connect(socket);
  const sanitized = requestUrl(url);
  const track = yield* describeTrack(connection, sanitized);
  const setup = yield* connection.request("SETUP", track.controlUrl, {
    Transport: `RTP/AVP/TCP;unicast;interleaved=${RTP_CHANNEL}-${RTP_CHANNEL + 1}`,
  });
  const session = setup.headers.get("session")?.split(";")[0]?.trim();
  if (session === undefined || session === "") {
    return yield* new PierCameraError({
      reason: "protocol",
      detail: "Pier camera sent no RTSP session.",
    });
  }
  yield* connection.request("PLAY", sanitized, { Session: session, Range: "npt=0.000-" });
  yield* Effect.sleep(KEEPALIVE_INTERVAL).pipe(
    Effect.andThen(
      Effect.suspend(() =>
        connection.write(
          encodeRequest("OPTIONS", sanitized, connection.nextCseq(), { Session: session }),
        ),
      ),
    ),
    Effect.forever,
    Effect.ignore,
    Effect.forkScoped,
  );

  const depacketizer = createDepacketizer(track);
  const next = Effect.gen(function* () {
    while (true) {
      const units: Array<AccessUnit> = [];
      for (const message of connection.pending.splice(0)) {
        if (message._tag === "Interleaved" && message.channel === RTP_CHANNEL) {
          units.push(...depacketizer.push(message.payload));
        }
      }
      if (units.length > 0) return units;
      yield* connection.pull;
    }
  });
  return { description: () => describeFrom(depacketizer.parameterSets), next };
});
