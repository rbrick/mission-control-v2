import type { ImageSummary, ObservatoryDriverError } from "@mission-control/core/driver";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";

export type ObservatoryImagePreviewState = "idle" | "queued" | "processing" | "ready" | "failed";

export type ObservatoryImageResult =
  | {
      readonly status: "ready";
      readonly jpegBase64: string;
    }
  | {
      readonly status: "queued" | "processing";
      readonly queuePosition: number;
      readonly queueLength: number;
    }
  | {
      readonly status: "failed";
      readonly detail: string;
    };

export interface AnnotatedRecentImage extends ImageSummary {
  readonly previewState: ObservatoryImagePreviewState;
}

export interface ImageQueueSnapshot {
  readonly processingIndex?: number;
  readonly queuedIndices: ReadonlyArray<number>;
  readonly readyCount: number;
  readonly failedCount: number;
}

export interface ObservatoryImageQueue {
  readonly annotate: (images: ReadonlyArray<ImageSummary>) => Effect.Effect<{
    readonly recentImages: ReadonlyArray<AnnotatedRecentImage>;
    readonly imageQueue: ImageQueueSnapshot;
  }>;
  readonly request: (
    index: number,
    options?: { readonly retry?: boolean },
  ) => Effect.Effect<ObservatoryImageResult>;
}

interface QueueEntry {
  readonly index: number;
  readonly key: string;
}

const DEFAULT_MAX_CACHED = 32;
const DEFAULT_AUTO_QUEUE_LATEST = 8;
const DEFAULT_INTER_FRAME_DELAY_MS = 200;

const frameKey = (index: number, takenAt: string) => `${index}:${takenAt}`;

/**
 * Serializes downscaled image preview fetches from NINA behind a single worker with an LRU cache
 * and priority queue, keeping NINA responsive while automatically warming recent frames.
 */
export const makeObservatoryImageQueueInScope = Effect.fn("ObservatoryImageQueue.makeInScope")(
  function* (
    lifetime: Scope.Scope,
    fetchImage: (index: number) => Effect.Effect<Uint8Array, ObservatoryDriverError>,
    options: {
      readonly maxCached?: number;
      readonly autoQueueLatest?: number;
      readonly interFrameDelayMs?: number;
    } = {},
  ) {
    const maxCached = options.maxCached ?? DEFAULT_MAX_CACHED;
    const autoQueueLatest = options.autoQueueLatest ?? DEFAULT_AUTO_QUEUE_LATEST;
    const interFrameDelayMs = options.interFrameDelayMs ?? DEFAULT_INTER_FRAME_DELAY_MS;
    const knownFrames = new Map<number, ImageSummary>();
    const cache = new Map<string, Uint8Array>();
    const failed = new Map<string, string>();
    const priorityQueue: Array<QueueEntry> = [];
    const backgroundQueue: Array<QueueEntry> = [];
    let processing: QueueEntry | null = null;
    let workerRunning = false;

    const setCached = (key: string, bytes: Uint8Array) => {
      cache.delete(key);
      cache.set(key, bytes);
      while (cache.size > maxCached) {
        const oldest = cache.keys().next().value;
        if (oldest === undefined) break;
        cache.delete(oldest);
      }
    };

    const touchCached = (key: string): Uint8Array | undefined => {
      const bytes = cache.get(key);
      if (bytes === undefined) return undefined;
      cache.delete(key);
      cache.set(key, bytes);
      return bytes;
    };

    const removeFromQueues = (key: string) => {
      for (let i = priorityQueue.length - 1; i >= 0; i--) {
        if (priorityQueue[i]?.key === key) priorityQueue.splice(i, 1);
      }
      for (let i = backgroundQueue.length - 1; i >= 0; i--) {
        if (backgroundQueue[i]?.key === key) backgroundQueue.splice(i, 1);
      }
    };

    const isQueuedOrProcessing = (key: string) =>
      processing?.key === key ||
      priorityQueue.some((entry) => entry.key === key) ||
      backgroundQueue.some((entry) => entry.key === key);

    const popNext = (): QueueEntry | undefined => priorityQueue.shift() ?? backgroundQueue.shift();

    const isCurrentSlot = (entry: QueueEntry): boolean => {
      const known = knownFrames.get(entry.index);
      return known === undefined || frameKey(known.index, known.takenAt) === entry.key;
    };

    const processOne = (entry: QueueEntry) =>
      fetchImage(entry.index).pipe(
        Effect.matchEffect({
          onSuccess: (bytes) =>
            Effect.sync(() => {
              // Skip storing if this NINA history index was replaced by a newer session frame mid-fetch.
              if (!isCurrentSlot(entry)) return;
              failed.delete(entry.key);
              setCached(entry.key, bytes);
            }),
          onFailure: (error) =>
            Effect.sync(() => {
              if (!isCurrentSlot(entry)) return;
              failed.set(entry.key, error.detail);
            }),
        }),
        Effect.ensuring(
          Effect.sync(() => {
            if (processing?.key === entry.key) {
              processing = null;
            }
          }),
        ),
      );

    const kickWorker: Effect.Effect<void> = Effect.suspend(() => {
      if (workerRunning) return Effect.void;
      const first = popNext();
      if (first === undefined) return Effect.void;
      workerRunning = true;
      processing = first;

      const runLoop = Effect.fn("ObservatoryImageQueue.runLoop")(
        function* (initial: QueueEntry) {
          let current: QueueEntry | undefined = initial;
          while (current !== undefined) {
            yield* processOne(current);
            const urgent = priorityQueue.shift();
            if (urgent !== undefined) {
              current = urgent;
              processing = current;
              continue;
            }
            if (backgroundQueue.length > 0 && interFrameDelayMs > 0) {
              yield* Effect.sleep(`${interFrameDelayMs} millis`);
            }
            current = popNext();
            if (current !== undefined) {
              processing = current;
            }
          }
        },
        Effect.ensuring(
          Effect.sync(() => {
            processing = null;
            workerRunning = false;
          }),
        ),
      );

      return runLoop(first).pipe(Effect.forkIn(lifetime), Effect.asVoid);
    });

    const sync = Effect.fn("ObservatoryImageQueue.sync")(function* (
      images: ReadonlyArray<ImageSummary>,
    ) {
      for (const image of images) {
        const previous = knownFrames.get(image.index);
        if (previous !== undefined && previous.takenAt !== image.takenAt) {
          const oldKey = frameKey(previous.index, previous.takenAt);
          cache.delete(oldKey);
          failed.delete(oldKey);
          removeFromQueues(oldKey);
        } else if (previous === undefined && image.takenAt !== "") {
          const placeholderKey = frameKey(image.index, "");
          cache.delete(placeholderKey);
          failed.delete(placeholderKey);
          removeFromQueues(placeholderKey);
        }
        knownFrames.set(image.index, image);
      }

      if (autoQueueLatest > 0) {
        const toWarm = images
          .slice(-autoQueueLatest)
          .toReversed()
          .map((image) => ({
            index: image.index,
            key: frameKey(image.index, image.takenAt),
          }))
          .filter(
            (entry) =>
              !cache.has(entry.key) && !failed.has(entry.key) && !isQueuedOrProcessing(entry.key),
          );
        if (toWarm.length > 0) {
          backgroundQueue.unshift(...toWarm);
        }
      }

      yield* kickWorker;
    });

    const annotate: ObservatoryImageQueue["annotate"] = Effect.fn("ObservatoryImageQueue.annotate")(
      function* (images) {
        yield* sync(images);
        let readyCount = 0;
        let failedCount = 0;
        const recentImages: Array<AnnotatedRecentImage> = images.map((image) => {
          const key = frameKey(image.index, image.takenAt);
          let previewState: ObservatoryImagePreviewState;
          if (cache.has(key)) {
            previewState = "ready";
            readyCount++;
          } else if (failed.has(key)) {
            previewState = "failed";
            failedCount++;
          } else if (processing?.key === key) {
            previewState = "processing";
          } else if (
            priorityQueue.some((entry) => entry.key === key) ||
            backgroundQueue.some((entry) => entry.key === key)
          ) {
            previewState = "queued";
          } else {
            previewState = "idle";
          }
          return { ...image, previewState };
        });
        const currentProcessing = processing;
        return {
          recentImages,
          imageQueue: {
            ...(currentProcessing === null ? {} : { processingIndex: currentProcessing.index }),
            queuedIndices: [...priorityQueue, ...backgroundQueue].map((entry) => entry.index),
            readyCount,
            failedCount,
          },
        };
      },
    );

    const request: ObservatoryImageQueue["request"] = Effect.fn("ObservatoryImageQueue.request")(
      function* (index, requestOptions = {}) {
        const known = knownFrames.get(index);
        const key = frameKey(index, known?.takenAt ?? "");

        const cached = touchCached(key);
        if (cached !== undefined) {
          return {
            status: "ready",
            jpegBase64: Buffer.from(cached).toString("base64"),
          } satisfies ObservatoryImageResult;
        }

        if (requestOptions.retry === true) {
          failed.delete(key);
        } else {
          const failureDetail = failed.get(key);
          if (failureDetail !== undefined) {
            return { status: "failed", detail: failureDetail } satisfies ObservatoryImageResult;
          }
        }

        if (processing?.key === key) {
          return {
            status: "processing",
            queuePosition: 0,
            queueLength: 1 + priorityQueue.length + backgroundQueue.length,
          } satisfies ObservatoryImageResult;
        }

        removeFromQueues(key);
        priorityQueue.unshift({ index, key });
        yield* kickWorker;

        const currentProcessing = processing;
        const activeCount = currentProcessing === null ? 0 : 1;
        const queueLength = activeCount + priorityQueue.length + backgroundQueue.length;
        if (currentProcessing?.key === key) {
          return {
            status: "processing",
            queuePosition: 0,
            queueLength,
          } satisfies ObservatoryImageResult;
        }
        const priorityIndex = priorityQueue.findIndex((entry) => entry.key === key);
        return {
          status: "queued",
          queuePosition: Math.max(1, activeCount + (priorityIndex >= 0 ? priorityIndex : 0)),
          queueLength,
        } satisfies ObservatoryImageResult;
      },
    );

    return { annotate, request } satisfies ObservatoryImageQueue;
  },
);

/** Convenience wrapper binding the queue to the current Effect scope. */
export const makeObservatoryImageQueue = Effect.fn("ObservatoryImageQueue.make")(function* (
  fetchImage: (index: number) => Effect.Effect<Uint8Array, ObservatoryDriverError>,
  options: {
    readonly maxCached?: number;
    readonly autoQueueLatest?: number;
    readonly interFrameDelayMs?: number;
  } = {},
) {
  const scope = yield* Effect.scope;
  return yield* makeObservatoryImageQueueInScope(scope, fetchImage, options);
});
