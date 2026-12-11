import { openObservatoryCameraSocket } from "@discovery/protocol/camera";
import { createFmp4Muxer, type Fmp4Output } from "@discovery/protocol/fmp4";
import * as React from "react";
import { ActivityIndicator, View } from "react-native";

import { Button } from "../../components/ui/button";
import { Text } from "../../components/ui/text";
import { isDesktopShell } from "../../lib/desktopShell";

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
const MAX_QUEUED_SEGMENTS = 16;
const MIN_SEEK_INTERVAL_MS = 1000;
const CONNECT_TIMEOUT_MS = 90_000;
const FRAME_FLUSH_MS = 150;
// The camera can expose for 60 s, then needs time to read out and buffer video for playback.
const FIRST_FRAME_TIMEOUT_MS = 90_000;
const DECODER_TIMEOUT_MS = 15_000;
const PRESENTATION_TIMEOUT_MS = 75_000;

const managedMediaSource = (globalThis as { ManagedMediaSource?: typeof MediaSource }).ManagedMediaSource;
const MediaSourceType: typeof MediaSource | undefined = isDesktopShell()
  ? globalThis.MediaSource ?? managedMediaSource
  : managedMediaSource ?? globalThis.MediaSource;

export function PierCameraPlayer({ resolveStreamUrl, rigId, detail, fill }: PierCameraPlayerProps) {
  const videoRef = React.useRef<HTMLVideoElement>(null);
  const [attempt, setAttempt] = React.useState(0);
  const [failureReason, setFailureReason] = React.useState<string | null>(null);
  const [state, setState] = React.useState<CameraStreamState>(
    MediaSourceType === undefined ? "unsupported" : "connecting",
  );

  React.useEffect(() => {
    const video = videoRef.current;
    if (MediaSourceType === undefined || video === null) return;
    setState("connecting");
    setFailureReason(null);
    const abort = new AbortController();
    let objectUrl: string | null = null;
    let connectTimer: ReturnType<typeof setTimeout> | undefined;
    let frameTimer: ReturnType<typeof setTimeout> | undefined;
    let setupTimer: ReturnType<typeof setTimeout> | undefined;
    let presentationTimer: ReturnType<typeof setInterval> | undefined;
    let presentationCallback: number | undefined;

    // Defer MediaSource/decoder setup by one frame so the page paints before WebView2 initializes H.264.
    const start = () => {
      if (abort.signal.aborted) return;
      const mediaSource = new MediaSourceType();
      const desktop = isDesktopShell();
      if (!desktop) {
        objectUrl = URL.createObjectURL(mediaSource);
        video.disableRemotePlayback = true;
        video.src = objectUrl;
      }
      const muxer = createFmp4Muxer();
      const queue: Fmp4Output[] = [];
      let sourceBuffer: SourceBuffer | undefined;
      let waitForKeyframe = false;
      let lastSeekAt = 0;
      let streaming = false;
      let lastPacketAt = 0;
      let sparseStream = false;
      let lastPresentedAt = 0;
      let bufferedEnd = 0;

      const failStream = (reason?: string) => {
        if (abort.signal.aborted) return;
        clearTimeout(connectTimer);
        clearTimeout(frameTimer);
        clearInterval(presentationTimer);
        if (reason) {
          console.warn("[pier-cam]", reason);
          setFailureReason(reason);
        }
        setState("error");
        abort.abort();
      };

      const waitFor = (timeout: number, reason: string) => {
        clearTimeout(connectTimer);
        connectTimer = setTimeout(() => {
          if (!streaming) failStream(reason);
        }, timeout);
      };
      waitFor(CONNECT_TIMEOUT_MS, "Timed out connecting to the pier camera.");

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
            // "sequence" places each appended frame contiguously with zero gaps, preventing
            // WebKit/AVFoundation from turning 1 fps segments into disjoint 16 ms islands.
            sourceBuffer.mode = "sequence";
            sourceBuffer.addEventListener("updateend", pump, { signal: abort.signal });
            sourceBuffer.addEventListener("error", () => failStream("SourceBuffer error"), { signal: abort.signal });
          } catch (cause) {
            failStream(`addSourceBuffer failed: ${String(cause)}`);
            return;
          }
        }
        if (sourceBuffer.updating) return;
        try {
          const { buffered } = sourceBuffer;
          if (buffered.length > 0) {
            const firstStart = buffered.start(0);
            const lastStart = buffered.start(buffered.length - 1);
            const end = buffered.end(buffered.length - 1);
            const previousEnd = bufferedEnd;
            bufferedEnd = end;
            const now = Date.now();
            if (
              desktop &&
              streaming &&
              sparseStream &&
              !video.seeking &&
              now - lastSeekAt >= MIN_SEEK_INTERVAL_MS &&
              video.readyState < HTMLMediaElement.HAVE_FUTURE_DATA &&
              previousEnd > 0 &&
              end > previousEnd &&
              video.currentTime >= previousEnd - 0.05 &&
              video.currentTime < end
            ) {
              // A long exposure often leaves playback waiting at the previous sample's end.
              video.currentTime = Math.max(lastStart, previousEnd + (end - previousEnd) / 2);
              lastSeekAt = now;
              void video.play().catch(() => undefined);
            } else if (!video.seeking && video.currentTime < lastStart) {
              lastSeekAt = now;
              video.currentTime = lastStart;
            } else if (
              streaming &&
              !video.seeking &&
              end - video.currentTime > MAX_LATENCY_SEC &&
              now - lastSeekAt >= MIN_SEEK_INTERVAL_MS
            ) {
              lastSeekAt = now;
              video.currentTime = Math.max(lastStart, end - 0.25);
            }
            if (video.currentTime - firstStart > KEEP_BEHIND_SEC * 2) {
              sourceBuffer.remove(firstStart, video.currentTime - KEEP_BEHIND_SEC);
              return;
            }
          }
          const next = queue.shift();
          if (next === undefined) return;
          // Replay can arrive in a burst. Batch media to avoid an update cycle per frame.
          let count = 0;
          while (count < 7 && next.type === "media" && queue[count]?.type === "media") count++;
          if (count === 0) {
            sourceBuffer.appendBuffer(next.data);
          } else {
            const parts = [next, ...queue.splice(0, count)];
            const batch = new Uint8Array(parts.reduce((size, part) => size + part.data.byteLength, 0));
            let offset = 0;
            for (const part of parts) {
              batch.set(part.data, offset);
              offset += part.data.byteLength;
            }
            sourceBuffer.appendBuffer(batch);
          }
        } catch (cause) {
          failStream(`appendBuffer failed: ${String(cause)}`);
        }
      };

      const enqueue = (outputs: ReadonlyArray<Fmp4Output>) => {
        if (abort.signal.aborted) return;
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
        // Open the decoder only after a complete keyframe is available.
        if (objectUrl === null && queue.some((output) => output.type === "media")) {
          try {
            objectUrl = URL.createObjectURL(mediaSource);
            video.disableRemotePlayback = true;
            video.src = objectUrl;
            void video.play().catch(() => undefined);
            waitFor(DECODER_TIMEOUT_MS, "Pier camera sent video, but playback did not start.");
          } catch (cause) {
            failStream(`Could not open the video decoder: ${String(cause)}`);
          }
        }
        pump();
      };

      mediaSource.addEventListener("sourceopen", pump, { signal: abort.signal });
      if (desktop && typeof video.requestVideoFrameCallback === "function") {
        const presented = () => {
          if (abort.signal.aborted) return;
          lastPresentedAt = Date.now();
          presentationCallback = video.requestVideoFrameCallback(presented);
        };
        presentationCallback = video.requestVideoFrameCallback(presented);
        document.addEventListener("visibilitychange", () => {
          if (!document.hidden) lastPresentedAt = Date.now();
        }, { signal: abort.signal });
        presentationTimer = setInterval(() => {
          if (!document.hidden && streaming && lastPacketAt - lastPresentedAt > PRESENTATION_TIMEOUT_MS) {
            failStream("Pier camera frames are arriving, but the desktop player stopped displaying them.");
          }
        }, 5_000);
      }
      video.addEventListener(
        "loadeddata",
        () => {
          streaming = true;
          lastPresentedAt = Date.now();
          clearTimeout(connectTimer);
          setState("streaming");
        },
        { signal: abort.signal },
      );
      video.addEventListener("canplay", () => void video.play().catch(() => undefined), {
        signal: abort.signal,
      });
      video.addEventListener("error", () => {
        failStream(video.error?.message || "The video decoder could not play the pier camera stream.");
      }, { signal: abort.signal });

      void (async () => {
        try {
          const streamUrl = await resolveStreamUrl(abort.signal);
          if (abort.signal.aborted) return;
          openObservatoryCameraSocket({
            url: streamUrl,
            signal: abort.signal,
            onEvent: (event) => {
              if (event.type === "error") {
                console.warn("[pier-cam] socket error:", event.code);
                clearTimeout(connectTimer);
                setFailureReason(`Camera stream error (${event.code})`);
                setState(event.code === "connection" ? "error" : "unsupported");
                abort.abort();
                return;
              }
              if (event.type === "closed") {
                if (!abort.signal.aborted) {
                  failStream(event.reason || `Camera connection closed (code ${event.code}).`);
                }
                return;
              }
              if (event.type === "ready") {
                if (event.value.codec !== undefined && !event.value.codec.startsWith("avc1.")) {
                  clearTimeout(connectTimer);
                  setState("unsupported");
                  abort.abort();
                } else if (!streaming && (!desktop || objectUrl === null)) {
                  waitFor(FIRST_FRAME_TIMEOUT_MS, "Timed out waiting for first pier camera frame.");
                }
                return;
              }
              const receivedAt = Date.now();
              sparseStream = lastPacketAt > 0 && receivedAt - lastPacketAt >= MIN_SEEK_INTERVAL_MS;
              lastPacketAt = receivedAt;
              clearTimeout(frameTimer);
              enqueue(muxer.push(event.value));
              if (!abort.signal.aborted) {
                frameTimer = setTimeout(() => enqueue(muxer.flush()), FRAME_FLUSH_MS);
              }
            },
          });
        } catch (cause) {
          failStream(`resolveStreamUrl failed: ${String(cause)}`);
        }
      })();
    };
    const rafId = requestAnimationFrame(() => {
      setupTimer = setTimeout(start, 0);
    });

    return () => {
      cancelAnimationFrame(rafId);
      clearTimeout(setupTimer);
      clearTimeout(connectTimer);
      clearTimeout(frameTimer);
      clearInterval(presentationTimer);
      if (presentationCallback !== undefined) video.cancelVideoFrameCallback(presentationCallback);
      abort.abort();
      if (objectUrl !== null) {
        video.pause();
        video.removeAttribute("src");
        video.load();
        URL.revokeObjectURL(objectUrl);
      }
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
                {failureReason ?? detail ?? "Pier camera stream unavailable."}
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
