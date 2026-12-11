import {
  decodeObservatoryCameraFrame,
  OBSERVATORY_CAMERA_STREAM_PATH,
  ObservatoryCameraStreamReady,
  type ObservatoryCameraFrame,
} from "./observatory.ts";
import * as Schema from "effect/Schema";

const decodeReady = Schema.decodeUnknownSync(Schema.fromJsonString(ObservatoryCameraStreamReady));

export const observatoryCameraStreamUrl = (input: {
  readonly baseUrl: string;
  readonly wsTicket?: string | undefined;
  readonly rigId?: string | undefined;
}): string => {
  const base = input.baseUrl.replace(/\/+$/, "");
  const url = new URL(`${base}${OBSERVATORY_CAMERA_STREAM_PATH}`);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  if (input.wsTicket !== undefined && input.wsTicket !== "") {
    url.searchParams.set("wsTicket", input.wsTicket);
  }
  if (input.rigId !== undefined && input.rigId !== "") {
    url.searchParams.set("rig", input.rigId);
  }
  return url.toString();
};

export type ObservatoryCameraSocketEvent =
  | { readonly type: "ready"; readonly value: ObservatoryCameraStreamReady }
  | { readonly type: "frame"; readonly value: ObservatoryCameraFrame }
  | { readonly type: "error"; readonly code: "connection" | "metadata" | "frame" }
  | { readonly type: "closed"; readonly code: number; readonly reason: string };

export const openObservatoryCameraSocket = (input: {
  readonly url: string;
  readonly signal: AbortSignal;
  readonly onEvent: (event: ObservatoryCameraSocketEvent) => void;
  readonly createSocket?: (url: string) => WebSocket;
}) => {
  const socket = (input.createSocket ?? ((url) => new WebSocket(url)))(input.url);
  socket.binaryType = "arraybuffer";
  socket.addEventListener("message", ({ data }) => {
    if (typeof data === "string") {
      try {
        input.onEvent({ type: "ready", value: decodeReady(data) });
      } catch {
        input.onEvent({ type: "error", code: "metadata" });
        socket.close(1002, "invalid metadata");
      }
      return;
    }
    if (!(data instanceof ArrayBuffer)) return;
    const frame = decodeObservatoryCameraFrame(new Uint8Array(data));
    if (frame === undefined) {
      input.onEvent({ type: "error", code: "frame" });
      socket.close(1002, "invalid frame");
      return;
    }
    input.onEvent({ type: "frame", value: frame });
  });
  socket.addEventListener("error", () => input.onEvent({ type: "error", code: "connection" }));
  socket.addEventListener("close", ({ code, reason }) => input.onEvent({ type: "closed", code, reason }));
  const close = () => socket.close(1000, "viewer closed");
  input.signal.addEventListener("abort", close, { once: true });
  if (input.signal.aborted) close();
  return socket;
};
