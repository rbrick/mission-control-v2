import { openObservatoryCameraSocket } from "@discovery/protocol/camera";
import { createFmp4Muxer, type Fmp4Output } from "@discovery/protocol/fmp4";
import type { ObservatoryCameraFrame } from "@discovery/protocol/observatory";
import * as React from "react";
import { ActivityIndicator, View } from "react-native";

import { Button } from "../../components/ui/button";
import { Text } from "../../components/ui/text";
import { isDesktopShell } from "../../lib/desktopShell";
import { startLinuxCamera } from "./linuxCamera";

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
// Allow the complete 16-frame server replay plus initialization and live arrivals.
const MAX_QUEUED_SEGMENTS = 32;
const MIN_SEEK_INTERVAL_MS = 1000;
const CONNECT_TIMEOUT_MS = 90_000;
const FRAME_FLUSH_MS = 150;
// The camera can expose for 60 s, then needs time to read out and buffer video for playback.
const FIRST_FRAME_TIMEOUT_MS = 90_000;
const DECODER_TIMEOUT_MS = 30_000;
const PRESENTATION_TIMEOUT_MS = 75_000;
const MAX_AUTO_RETRIES = 3;
const AUTO_RETRY_BACKOFF_MS = [2_000, 4_000, 8_000] as const;

const managedMediaSource = (globalThis as { ManagedMediaSource?: typeof MediaSource }).ManagedMediaSource;
const MediaSourceType: typeof MediaSource | undefined = isDesktopShell()
  ? globalThis.MediaSource ?? managedMediaSource
  : managedMediaSource ?? globalThis.MediaSource;

export function PierCameraPlayer({ resolveStreamUrl, rigId, detail, fill }: PierCameraPlayerProps) {
  const [workerFailed, setWorkerFailed] = React.useState(false);
  const useCanvas = !workerFailed && isDesktopShell() && /Linux/i.test(navigator.userAgent);
  const canvasRef = React.useRef<HTMLCanvasElement>(null);
  const videoRef = React.useRef<HTMLVideoElement>(null);
  const autoRetriesRef = React.useRef(0);
  const [attempt, setAttempt] = React.useState(0);
  const [failureReason, setFailureReason] = React.useState<string | null>(null);
  const [state, setState] = React.useState<CameraStreamState>(
    !useCanvas && MediaSourceType === undefined ? "unsupported" : "connecting",
  );

  React.useEffect(() => {
    autoRetriesRef.current = 0;
  }, [resolveStreamUrl, rigId]);

  React.useEffect(() => {
    const video = videoRef.current;
    const canvas = canvasRef.current;
    if (!useCanvas && MediaSourceType === undefined) {
      setState("unsupported");
      return;
    }
    setState("connecting");
    setFailureReason(null);
    const abort = new AbortController();
    let objectUrl: string | null = null;
    let connectTimer: ReturnType<typeof setTimeout> | undefined;
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    abort.signal.addEventListener("abort", () => clearTimeout(idleTimer), { once: true });
    let frameTimer: ReturnType<typeof setTimeout> | undefined;
    let setupTimer: ReturnType<typeof setTimeout> | undefined;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let presentationTimer: ReturnType<typeof setInterval> | undefined;
    let presentationCallback: number | undefined;

    const detachVideo = () => {
      if (video && objectUrl !== null) {
        video.pause();
        video.removeAttribute("src");
        video.load();
        URL.revokeObjectURL(objectUrl);
        objectUrl = null;
      }
    };

    // Defer MediaSource/decoder setup by one frame so the page paints before WebView2 initializes H.264.
    const start = () => {
      if (abort.signal.aborted) return;
      const desktop = isDesktopShell();
      let streaming = false;
      let lastPacketAt = 0;
      let sparseStream = false;
      let lastPresentedAt = 0;
      let bufferedEnd = 0;
      let mediaAppended = 0;
      let decoderTimerArmed = false;

      const markStreaming = () => {
        if (streaming) return;
        lastPresentedAt = Date.now();
        streaming = true;
        clearTimeout(connectTimer);
        autoRetriesRef.current = 0;
        setState("streaming");
      };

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
        detachVideo();
        if (autoRetriesRef.current < MAX_AUTO_RETRIES) {
          const delayMs = AUTO_RETRY_BACKOFF_MS[autoRetriesRef.current] ?? 8_000;
          autoRetriesRef.current += 1;
          retryTimer = setTimeout(() => {
            setAttempt((n) => n + 1);
          }, delayMs);
        }
      };

      const waitFor = (timeout: number, reason: string) => {
        clearTimeout(connectTimer);
        connectTimer = setTimeout(() => {
          if (!streaming) {
            const bufferedRanges: string[] = [];
            for (let i = 0; video && i < video.buffered.length; i++) {
              bufferedRanges.push(
                `${video.buffered.start(i).toFixed(2)}-${video.buffered.end(i).toFixed(2)}`,
              );
            }
            console.warn("[pier-cam] timeout diagnostics", {
              reason,
              readyState: video?.readyState,
              mediaAppended,
              buffered: bufferedRanges,
              videoErrorCode: video?.error?.code ?? null,
            });
            failStream(reason);
          }
        }, timeout);
      };
      waitFor(CONNECT_TIMEOUT_MS, "Timed out connecting to the pier camera.");

      const connect = (push: (frame: ObservatoryCameraFrame) => void) => {
        void (async () => {
          try {
            const streamUrl = await resolveStreamUrl(abort.signal);
            if (abort.signal.aborted) return;
            openObservatoryCameraSocket({
              url: streamUrl,
              signal: abort.signal,
              onEvent: (event) => {
                if (abort.signal.aborted) return;
                if (event.type === "error") {
                  console.warn("[pier-cam] socket error:", event.code);
                  if (event.code === "connection") {
                    failStream(`Camera stream error (${event.code})`);
                  } else {
                    clearTimeout(connectTimer);
                    clearTimeout(frameTimer);
                    clearInterval(presentationTimer);
                    setFailureReason(`Camera stream error (${event.code})`);
                    setState("unsupported");
                    abort.abort();
                    detachVideo();
                  }
                  return;
                }
                if (event.type === "closed") {
                  failStream(event.reason || `Camera connection closed (code ${event.code}).`);
                  return;
                }
                if (event.type === "ready") {
                  if (event.value.codec !== undefined && !event.value.codec.startsWith("avc1.")) {
                    clearTimeout(connectTimer);
                    setState("unsupported");
                    abort.abort();
                    detachVideo();
                  } else if (!streaming && (!desktop || objectUrl === null)) {
                    waitFor(FIRST_FRAME_TIMEOUT_MS, "Timed out waiting for first pier camera frame.");
                  }
                  return;
                }
                // A socket can stay open after its upstream stops sending pictures.
                clearTimeout(idleTimer);
                idleTimer = setTimeout(() => {
                  failStream("The pier camera stopped sending frames.");
                }, FIRST_FRAME_TIMEOUT_MS);
                push(event.value);
              },
            });
          } catch (cause) {
            failStream(`resolveStreamUrl failed: ${String(cause)}`);
          }
        })();
      };

      if (useCanvas && canvas) {
        const fallback = () => {
          if (abort.signal.aborted) return;
          console.warn("[pier-cam] Linux decoder unavailable, falling back to MediaSource.");
          clearTimeout(connectTimer);
          abort.abort();
          setWorkerFailed(true);
        };
        try {
          connect(startLinuxCamera(canvas, abort.signal, markStreaming, fallback));
        } catch {
          fallback();
        }
        return;
      }
      if (!video || !MediaSourceType) return;
      const mediaSource = new MediaSourceType();
      if (!desktop) {
        objectUrl = URL.createObjectURL(mediaSource);
        video.muted = true;
        video.disableRemotePlayback = true;
        video.src = objectUrl;
      }
      const muxer = createFmp4Muxer();
      const queue: Fmp4Output[] = [];
      let sourceBuffer: SourceBuffer | undefined;
      let waitForKeyframe = false;
      let lastSeekAt = 0;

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
            detachVideo();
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
            if (video.paused) {
              void video.play().catch(() => undefined);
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
            if (next.type === "media") mediaAppended += 1;
          } else {
            const parts = [next, ...queue.splice(0, count)];
            const batch = new Uint8Array(parts.reduce((size, part) => size + part.data.byteLength, 0));
            let offset = 0;
            for (const part of parts) {
              batch.set(part.data, offset);
              offset += part.data.byteLength;
            }
            sourceBuffer.appendBuffer(batch);
            mediaAppended += parts.length;
          }
          if (!streaming && !decoderTimerArmed && mediaAppended >= 3) {
            decoderTimerArmed = true;
            waitFor(DECODER_TIMEOUT_MS, "Pier camera sent video, but playback did not start.");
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
              if (!output.keyframe) {
                waitForKeyframe = true;
                continue;
              }
              queue.splice(0, queue.length, ...queue.filter((queued) => queued.type === "init"));
            }
          }
          queue.push(output);
        }
        // Open the decoder only after a complete keyframe is available; defer play() until buffered.
        if (objectUrl === null && queue.some((output) => output.type === "media")) {
          try {
            objectUrl = URL.createObjectURL(mediaSource);
            video.muted = true;
            video.disableRemotePlayback = true;
            video.src = objectUrl;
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
          markStreaming();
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
          markStreaming();
          void video.play().catch(() => undefined);
        },
        { signal: abort.signal },
      );
      video.addEventListener(
        "canplay",
        () => {
          markStreaming();
          void video.play().catch(() => undefined);
        },
        { signal: abort.signal },
      );
      video.addEventListener("playing", markStreaming, { signal: abort.signal });
      video.addEventListener(
        "timeupdate",
        () => {
          if (video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) {
            markStreaming();
          }
        },
        { signal: abort.signal },
      );
      video.addEventListener("error", () => {
        failStream(video.error?.message || "The video decoder could not play the pier camera stream.");
      }, { signal: abort.signal });

      connect((frame) => {
        const receivedAt = Date.now();
        sparseStream = lastPacketAt > 0 && receivedAt - lastPacketAt >= MIN_SEEK_INTERVAL_MS;
        lastPacketAt = receivedAt;
        clearTimeout(frameTimer);
        enqueue(muxer.push(frame));
        if (!abort.signal.aborted) {
          frameTimer = setTimeout(() => enqueue(muxer.flush()), FRAME_FLUSH_MS);
        }
      });
    };
    const rafId = requestAnimationFrame(() => {
      setupTimer = setTimeout(start, 0);
    });

    return () => {
      cancelAnimationFrame(rafId);
      clearTimeout(setupTimer);
      clearTimeout(connectTimer);
      clearTimeout(frameTimer);
      clearTimeout(retryTimer);
      clearInterval(presentationTimer);
      if (presentationCallback !== undefined) video?.cancelVideoFrameCallback(presentationCallback);
      abort.abort();
      detachVideo();
    };
  }, [resolveStreamUrl, rigId, attempt, useCanvas]);

  return (
    <View
      className={fill ? "relative flex-1 overflow-hidden bg-black" : "relative overflow-hidden rounded-lg border border-border bg-black"}
      style={fill ? undefined : { height: 240 }}
    >
      {useCanvas ? (
        <canvas ref={canvasRef} style={{ width: "100%", height: "100%", objectFit: "contain" }} />
      ) : (
        <video
          ref={videoRef}
          style={{ width: "100%", height: "100%", objectFit: "contain" }}
          autoPlay
          muted
          playsInline
        />
      )}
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
              <Button
                variant="secondary"
                size="sm"
                onPress={() => {
                  autoRetriesRef.current = 0;
                  setAttempt((n) => n + 1);
                }}
              >
                <Text>Retry now</Text>
              </Button>
            </>
          )}
        </View>
      ) : null}
    </View>
  );
}
