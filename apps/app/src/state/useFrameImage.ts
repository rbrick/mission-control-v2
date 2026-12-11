import type { DiscoveryClient } from "@discovery/protocol/client";
import * as React from "react";

const QUEUE_POLL_MS = 1_500;

interface FrameIdentity {
  readonly index: number;
  readonly takenAt: string;
}

export type FrameImage =
  | { readonly state: "loading"; readonly label: string }
  | {
      readonly state: "ready";
      readonly frame: FrameIdentity;
      readonly uri: string;
      readonly isFallback: boolean;
      readonly onDecodeError: () => void;
    }
  | { readonly state: "failed"; readonly label: string };

/** Tries the most recent preview first, then walks backward past missing or unreadable frames. */
export function useFrameImage(
  client: DiscoveryClient | null,
  rigId: string | undefined,
  frames: ReadonlyArray<FrameIdentity> | undefined,
): { readonly image: FrameImage | null; readonly retry: () => void } {
  // Polling status can replace the array without changing the identities of its frames.
  const frameList = JSON.stringify(frames?.map(({ index, takenAt }) => ({ index, takenAt })) ?? []);
  const [image, setImage] = React.useState<FrameImage | null>(null);
  const [retryNonce, setRetryNonce] = React.useState(0);
  const handledRetry = React.useRef(0);

  React.useEffect(() => {
    const candidates = (JSON.parse(frameList) as FrameIdentity[]).reverse();
    if (!client || candidates.length === 0) {
      setImage(null);
      return;
    }
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let retry = retryNonce !== handledRetry.current;
    handledRetry.current = retryNonce;
    let position = 0;

    const load = async () => {
      if (abort.signal.aborted) return;
      const frame = candidates[position]!;
      const attempt = position;
      const skip = (reason: string) => {
        if (abort.signal.aborted || position !== attempt) return;
        position++;
        if (position === candidates.length) {
          setImage({ state: "failed", label: candidates.length === 1 ? reason : "No recent frame preview could be loaded." });
          return;
        }
        setImage({ state: "loading", label: "Looking for an earlier frame…" });
        void load();
      };
      try {
        const res = await client.image(frame.index, { rigId, retry, signal: abort.signal });
        if (abort.signal.aborted) return;
        retry = false;
        if (res.status === "ready") {
          setImage({
            state: "ready",
            frame,
            isFallback: attempt > 0,
            uri: `data:image/jpeg;base64,${res.jpegBase64}`,
            onDecodeError: () => skip("Could not decode the frame preview."),
          });
        } else if (res.status === "failed") {
          skip(res.detail);
        } else {
          setImage({ state: "loading", label: `Rendering (${res.queuePosition}/${res.queueLength})…` });
          timer = setTimeout(() => void load(), QUEUE_POLL_MS);
        }
      } catch {
        if (!abort.signal.aborted) setImage({ state: "failed", label: "Could not load the frame." });
      }
    };

    setImage({ state: "loading", label: "Loading frame…" });
    void load();
    return () => {
      abort.abort();
      clearTimeout(timer);
    };
  }, [client, rigId, frameList, retryNonce]);

  return { image, retry: () => setRetryNonce((n) => n + 1) };
}
