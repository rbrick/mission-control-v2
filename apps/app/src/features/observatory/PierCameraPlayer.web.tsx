import { openObservatoryCameraSocket } from "@discovery/protocol/camera";
import { createFmp4Muxer, type Fmp4Output } from "@discovery/protocol/fmp4";
import * as React from "react";
import { ActivityIndicator, View } from "react-native";

import { Button } from "../../components/ui/button";
import { Text } from "../../components/ui/text";

export type CameraStreamState = "connecting" | "streaming" | "unsupported" | "error";

export interface PierCameraPlayerProps {
  readonly resolveStreamUrl: (signal: AbortSignal) => Promise<string>;
  readonly rigId?: string | undefined;
  readonly detail?: string | undefined;
  /** Fill the parent instead of using the fixed card height. */
  readonly fill?: boolean | undefined;
}

const MAX_LATENCY_SEC = 1;
const KEEP_BEHIND_SEC = 10;
const MAX_QUEUED_SEGMENTS = 90;
const MIN_SEEK_INTERVAL_MS = 1000;

const MediaSourceType: typeof MediaSource | undefined =
  (globalThis as { ManagedMediaSource?: typeof MediaSource }).ManagedMediaSource ??
  globalThis.MediaSource;

export function PierCameraPlayer({ resolveStreamUrl, rigId, detail, fill }: PierCameraPlayerProps) {
  const videoRef = React.useRef<HTMLVideoElement>(null);
  const [attempt, setAttempt] = React.useState(0);
  const [state, setState] = React.useState<CameraStreamState>(
    MediaSourceType === undefined ? "unsupported" : "connecting",
  );

  React.useEffect(() => {
    const video = videoRef.current;
    if (MediaSourceType === undefined || video === null) return;
    setState("connecting");
    const abort = new AbortController();
    const mediaSource = new MediaSourceType();
    const objectUrl = URL.createObjectURL(mediaSource);
    video.disableRemotePlayback = true;
    video.src = objectUrl;
    const muxer = createFmp4Muxer();
    const queue: Fmp4Output[] = [];
    let sourceBuffer: SourceBuffer | undefined;
    let waitForKeyframe = false;
    let lastSeekAt = 0;

    const failStream = () => {
      if (abort.signal.aborted) return;
      setState("error");
      abort.abort();
    };

    const pump = () => {
      if (abort.signal.aborted || mediaSource.readyState !== "open") return;
      if (sourceBuffer === undefined) {
        const initIndex = queue.findIndex((output) => output.type === "init");
        if (initIndex < 0) return;
        const init = queue[initIndex]!;
        if (init.type !== "init") return;
        if (initIndex > 0) queue.splice(0, initIndex);
        const mime = `video/mp4; codecs="${init.codec}"`;
        if (!MediaSourceType.isTypeSupported(mime)) {
          setState("unsupported");
          abort.abort();
          return;
        }
        try {
          sourceBuffer = mediaSource.addSourceBuffer(mime);
          sourceBuffer.mode = "segments";
          sourceBuffer.addEventListener("updateend", pump, { signal: abort.signal });
          sourceBuffer.addEventListener("error", failStream, { signal: abort.signal });
        } catch {
          failStream();
          return;
        }
      }
      if (sourceBuffer.updating) return;
      try {
        const { buffered } = sourceBuffer;
        if (buffered.length > 0) {
          const end = buffered.end(buffered.length - 1);
          const now = Date.now();
          if (
            video.readyState >= 2 &&
            !video.seeking &&
            end - video.currentTime > MAX_LATENCY_SEC &&
            now - lastSeekAt >= MIN_SEEK_INTERVAL_MS
          ) {
            lastSeekAt = now;
            video.currentTime = Math.max(buffered.start(buffered.length - 1), end - 0.1);
          }
          if (video.currentTime - buffered.start(0) > KEEP_BEHIND_SEC * 2) {
            sourceBuffer.remove(buffered.start(0), video.currentTime - KEEP_BEHIND_SEC);
            return;
          }
        }
        const next = queue.shift();
        if (next !== undefined) sourceBuffer.appendBuffer(next.data);
      } catch {
        failStream();
      }
    };

    const enqueue = (outputs: ReadonlyArray<Fmp4Output>) => {
      for (const output of outputs) {
        if (output.type === "media") {
          if (waitForKeyframe && !output.keyframe) continue;
          waitForKeyframe = false;
          if (queue.length >= MAX_QUEUED_SEGMENTS) {
            queue.splice(0, queue.length, ...queue.filter((queued) => queued.type === "init"));
            waitForKeyframe = !output.keyframe;
            if (waitForKeyframe) continue;
          }
        }
        queue.push(output);
      }
      pump();
    };

    mediaSource.addEventListener("sourceopen", pump, { signal: abort.signal });
    video.addEventListener("loadeddata", () => setState("streaming"), { signal: abort.signal });
    video.addEventListener("canplay", () => void video.play().catch(() => undefined), {
      signal: abort.signal,
    });
    video.addEventListener("error", failStream, { signal: abort.signal });

    void (async () => {
      try {
        const streamUrl = await resolveStreamUrl(abort.signal);
        if (abort.signal.aborted) return;
        openObservatoryCameraSocket({
          url: streamUrl,
          signal: abort.signal,
          onEvent: (event) => {
            if (event.type === "error") {
              setState(event.code === "connection" ? "error" : "unsupported");
              return;
            }
            if (event.type === "closed") {
              if (!abort.signal.aborted && event.code !== 1000) setState("error");
              return;
            }
            if (event.type === "ready") {
              if (event.value.codec !== undefined && !event.value.codec.startsWith("avc1.")) {
                setState("unsupported");
                abort.abort();
              }
              return;
            }
            enqueue(muxer.push(event.value));
          },
        });
      } catch {
        if (!abort.signal.aborted) setState("error");
      }
    })();

    return () => {
      abort.abort();
      video.removeAttribute("src");
      video.load();
      URL.revokeObjectURL(objectUrl);
    };
  }, [resolveStreamUrl, rigId, attempt]);

  return (
    <View
      className={fill ? "relative flex-1 overflow-hidden bg-black" : "relative overflow-hidden rounded-lg border border-border bg-black"}
      style={fill ? undefined : { height: 240 }}
    >
      <video
        ref={videoRef}
        style={{ width: "100%", height: "100%", objectFit: "contain" }}
        autoPlay
        muted
        playsInline
      />
      {state !== "streaming" ? (
        <View
          className="absolute inset-0 items-center justify-center gap-3 px-4"
          style={{ backgroundColor: "rgba(9, 9, 11, 0.78)" }}
        >
          {state === "connecting" ? (
            <>
              <ActivityIndicator color="#fafafa" />
              <Text className="text-center text-xs text-white">Connecting to pier camera...</Text>
            </>
          ) : state === "unsupported" ? (
            <Text className="text-center text-xs text-white">
              This browser cannot decode H.264 MSE streams.
            </Text>
          ) : (
            <>
              <Text className="text-center text-xs text-white">
                {detail ?? "Pier camera stream unavailable."}
              </Text>
              <Button variant="secondary" size="sm" onPress={() => setAttempt((n) => n + 1)}>
                <Text>Retry</Text>
              </Button>
            </>
          )}
        </View>
      ) : null}
    </View>
  );
}
