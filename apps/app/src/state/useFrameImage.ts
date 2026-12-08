import type { MissionControlClient } from "@mission-control/protocol/client";
import * as React from "react";

const QUEUE_POLL_MS = 1_500;

export type FrameImage =
  | { readonly state: "loading"; readonly label: string }
  | { readonly state: "ready"; readonly uri: string }
  | { readonly state: "failed"; readonly label: string };

/** Loads one frame's JPEG preview, waiting while the rig PC is still rendering it. */
export function useFrameImage(
  client: MissionControlClient | null,
  rigId: string | undefined,
  index: number | undefined,
): { readonly image: FrameImage | null; readonly retry: () => void } {
  const [image, setImage] = React.useState<FrameImage | null>(null);
  const [retryNonce, setRetryNonce] = React.useState(0);

  React.useEffect(() => {
    if (!client || index === undefined) {
      setImage(null);
      return;
    }
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let retry = retryNonce > 0;
    setImage((prev) => (prev?.state === "ready" ? prev : { state: "loading", label: "Loading frame…" }));
    const load = () => {
      void client
        .image(index, { rigId, retry, signal: abort.signal })
        .then((res) => {
          if (abort.signal.aborted) return;
          retry = false;
          if (res.status === "ready") setImage({ state: "ready", uri: `data:image/jpeg;base64,${res.jpegBase64}` });
          else if (res.status === "failed") setImage({ state: "failed", label: res.detail });
          else {
            setImage((prev) =>
              prev?.state === "ready" ? prev : { state: "loading", label: `Rendering (${res.queuePosition}/${res.queueLength})…` },
            );
            timer = setTimeout(load, QUEUE_POLL_MS);
          }
        })
        .catch(() => {
          if (!abort.signal.aborted) setImage({ state: "failed", label: "Could not load the frame." });
        });
    };
    load();
    return () => {
      abort.abort();
      if (timer) clearTimeout(timer);
    };
  }, [client, rigId, index, retryNonce]);

  return { image, retry: () => setRetryNonce((n) => n + 1) };
}
