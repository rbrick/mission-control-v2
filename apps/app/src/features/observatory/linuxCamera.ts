import type { ObservatoryCameraFrame } from "@discovery/protocol/observatory";

export function startLinuxCamera(
  canvas: HTMLCanvasElement,
  signal: AbortSignal,
  presented: () => void,
  fallback: () => void,
) {
  const ctx = canvas.getContext("2d", { alpha: false });
  if (!ctx) throw new Error("Canvas unavailable");
  const worker = new Worker("/pier-camera-worker.js");
  const queue: ObservatoryCameraFrame[] = [];
  let available = false;
  let needKeyframe = true;
  let watchdog: ReturnType<typeof setTimeout> | undefined;

  const send = () => {
    if (!available || !queue.length || signal.aborted) return;
    const frame = queue.shift()!;
    available = false;
    worker.postMessage(frame, [frame.data.buffer]);
  };

  const arm = () => {
    watchdog ??= setTimeout(fallback, 15_000);
  };
  arm();
  signal.addEventListener("abort", () => {
    clearTimeout(watchdog);
    worker.terminate();
  }, { once: true });

  worker.onerror = fallback;
  worker.onmessage = ({ data }) => {
    if (signal.aborted) return;
    if (data === "failed") return fallback();
    if (data !== null) {
      clearTimeout(watchdog);
      watchdog = undefined;
      if (data !== "ready") {
        try {
          const { width, height, pixels } = data;
          if (canvas.width !== width) canvas.width = width;
          if (canvas.height !== height) canvas.height = height;
          ctx.putImageData(new ImageData(pixels, width, height), 0, 0);
          presented();
        } catch {
          return fallback();
        }
      }
    }
    available = true;
    if (queue.length) arm();
    send();
  };

  return (frame: ObservatoryCameraFrame) => {
    // One decode in flight. A newer IDR supersedes the entire pending GOP.
    if (frame.keyframe) {
      queue.length = 0;
      needKeyframe = false;
    }
    if (queue.length >= 32) needKeyframe = true;
    if (needKeyframe) return;
    queue.push(frame);
    arm();
    send();
  };
}
