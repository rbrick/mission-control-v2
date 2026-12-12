import { afterEach, expect, it, vi } from "vite-plus/test";

import { startLinuxCamera } from "./linuxCamera.ts";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("keeps one decode in flight, tolerates long exposures and detects a stuck worker", () => {
  vi.useFakeTimers();
  const postMessage = vi.fn();
  const terminate = vi.fn();
  let worker: Worker;
  vi.stubGlobal("Worker", class {
    constructor() {
      worker = this as unknown as Worker;
    }
    postMessage = postMessage;
    terminate = terminate;
  });
  vi.stubGlobal("ImageData", class {});
  const putImageData = vi.fn();
  const canvas = { getContext: () => ({ putImageData }) } as unknown as HTMLCanvasElement;
  const abort = new AbortController();
  const presented = vi.fn();
  const fallback = vi.fn();
  const push = startLinuxCamera(canvas, abort.signal, presented, fallback);
  const reply = (data: unknown) => worker.onmessage?.(new MessageEvent("message", { data }));
  const frame = (timestamp: number, keyframe = false) => ({
    data: Uint8Array.of(1), timestamp, keyframe,
  });
  push(frame(0));
  push(frame(1, true));
  expect(postMessage).not.toHaveBeenCalled();
  reply("ready");
  push(frame(2));
  push(frame(3, true));
  expect(postMessage).toHaveBeenCalledTimes(1);
  expect(presented).not.toHaveBeenCalled();
  reply({ width: 1, height: 1, pixels: new Uint8ClampedArray(4) });
  expect(postMessage.mock.calls[1]?.[0].timestamp).toBe(3);
  reply({ width: 1, height: 1, pixels: new Uint8ClampedArray(4) });
  expect(putImageData).toHaveBeenCalledTimes(2);
  expect(presented).toHaveBeenCalledTimes(2);
  vi.advanceTimersByTime(60_000);
  expect(fallback).not.toHaveBeenCalled();
  push(frame(4));
  vi.advanceTimersByTime(15_000);
  expect(fallback).toHaveBeenCalledOnce();
  abort.abort();
  expect(terminate).toHaveBeenCalledOnce();
});
