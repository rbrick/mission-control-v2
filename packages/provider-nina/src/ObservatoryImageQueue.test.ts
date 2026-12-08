import { describe, expect, it } from "@effect/vitest";
import { ObservatoryDriverError, type ImageSummary } from "@mission-control/core/driver";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";

import { makeObservatoryImageQueue } from "./ObservatoryImageQueue.ts";

const makeFrame = (index: number, takenAt = `2026-12-01T20:0${index}:00Z`): ImageSummary => ({
  index,
  imageType: "LIGHT",
  takenAt,
  targetName: "M42",
  filter: "L",
  exposureSec: 120,
  hfr: 2.1,
  stars: 420,
});

const flush = Effect.yieldNow;

describe("ObservatoryImageQueue", () => {
  it.effect(
    "processes frames sequentially (concurrency = 1) and serves cached frames immediately",
    () =>
      Effect.gen(function* () {
        let inFlight = 0;
        let maxInFlight = 0;
        const gates = new Map<number, Deferred.Deferred<Uint8Array, ObservatoryDriverError>>();
        const fetchOrder: Array<number> = [];

        const queue = yield* makeObservatoryImageQueue(
          (index) =>
            Effect.gen(function* () {
              fetchOrder.push(index);
              inFlight++;
              maxInFlight = Math.max(maxInFlight, inFlight);
              const gate = yield* Deferred.make<Uint8Array, ObservatoryDriverError>();
              gates.set(index, gate);
              return yield* Deferred.await(gate).pipe(
                Effect.ensuring(
                  Effect.sync(() => {
                    inFlight--;
                  }),
                ),
              );
            }),
          { autoQueueLatest: 3, interFrameDelayMs: 0 },
        );

        const frames = [makeFrame(0), makeFrame(1), makeFrame(2), makeFrame(3)];
        const firstAnnotation = yield* queue.annotate(frames);
        expect(firstAnnotation.imageQueue).toEqual({
          processingIndex: 3,
          queuedIndices: [2, 1],
          readyCount: 0,
          failedCount: 0,
        });
        expect(firstAnnotation.recentImages.map((image) => image.previewState)).toEqual([
          "idle",
          "queued",
          "queued",
          "processing",
        ]);

        yield* flush;
        expect(inFlight).toBe(1);
        expect(fetchOrder).toEqual([3]);

        yield* Deferred.succeed(gates.get(3)!, Uint8Array.from([3]));
        yield* flush;
        expect(maxInFlight).toBe(1);
        expect(fetchOrder).toEqual([3, 2]);

        const midAnnotation = yield* queue.annotate(frames);
        expect(midAnnotation.imageQueue.processingIndex).toBe(2);
        expect(midAnnotation.imageQueue.readyCount).toBe(1);
        expect(midAnnotation.recentImages[3]?.previewState).toBe("ready");

        const hit = yield* queue.request(3);
        expect(hit).toEqual({
          status: "ready",
          jpegBase64: Buffer.from([3]).toString("base64"),
        });
        expect(fetchOrder).toEqual([3, 2]);

        yield* Deferred.succeed(gates.get(2)!, Uint8Array.from([2]));
        yield* flush;
        yield* Deferred.succeed(gates.get(1)!, Uint8Array.from([1]));
        yield* flush;

        const doneAnnotation = yield* queue.annotate(frames);
        expect(doneAnnotation.imageQueue).toEqual({
          queuedIndices: [],
          readyCount: 3,
          failedCount: 0,
        });
        expect(maxInFlight).toBe(1);
      }),
  );

  it.effect(
    "returns queued immediately and bumps user-requested frames ahead of background work",
    () =>
      Effect.gen(function* () {
        const gates = new Map<number, Deferred.Deferred<Uint8Array, ObservatoryDriverError>>();
        const fetchOrder: Array<number> = [];

        const queue = yield* makeObservatoryImageQueue(
          (index) =>
            Effect.gen(function* () {
              fetchOrder.push(index);
              const gate = yield* Deferred.make<Uint8Array, ObservatoryDriverError>();
              gates.set(index, gate);
              return yield* Deferred.await(gate);
            }),
          { autoQueueLatest: 3, interFrameDelayMs: 0 },
        );

        yield* queue.annotate([makeFrame(0), makeFrame(1), makeFrame(2), makeFrame(3)]);
        yield* flush;

        const req0 = yield* queue.request(0);
        expect(req0).toEqual({
          status: "queued",
          queuePosition: 1,
          queueLength: 4,
        });

        const req3 = yield* queue.request(3);
        expect(req3).toEqual({
          status: "processing",
          queuePosition: 0,
          queueLength: 4,
        });

        yield* Deferred.succeed(gates.get(3)!, Uint8Array.from([3]));
        yield* flush;
        expect(fetchOrder).toEqual([3, 0]);

        yield* Deferred.succeed(gates.get(0)!, Uint8Array.from([0]));
        yield* flush;
        const hit0 = yield* queue.request(0);
        expect(hit0).toEqual({
          status: "ready",
          jpegBase64: Buffer.from([0]).toString("base64"),
        });

        yield* Deferred.succeed(gates.get(2)!, Uint8Array.from([2]));
        yield* flush;
        yield* Deferred.succeed(gates.get(1)!, Uint8Array.from([1]));
        yield* flush;
      }),
  );

  it.effect(
    "isolates per-frame failures, supports explicit retry, and invalidates changed sessions",
    () =>
      Effect.gen(function* () {
        let failFrame0 = true;
        let generation = 0;

        const queue = yield* makeObservatoryImageQueue(
          (index) =>
            Effect.sync(() => {
              if (index === 0 && failFrame0) {
                return new ObservatoryDriverError({
                  operation: "read image",
                  reason: "refused",
                  detail: "FITS file busy",
                });
              }
              return Uint8Array.from([index, ++generation]);
            }).pipe(
              Effect.flatMap((res) =>
                res instanceof ObservatoryDriverError ? Effect.fail(res) : Effect.succeed(res),
              ),
            ),
          { autoQueueLatest: 2, interFrameDelayMs: 0 },
        );

        const session1 = [makeFrame(0, "t1-0"), makeFrame(1, "t1-1")];
        yield* queue.annotate(session1);
        yield* flush;

        const failedResult = yield* queue.request(0);
        expect(failedResult).toEqual({ status: "failed", detail: "FITS file busy" });

        const ready1 = yield* queue.request(1);
        expect(ready1.status).toBe("ready");

        failFrame0 = false;
        const retried = yield* queue.request(0, { retry: true });
        expect(retried.status === "processing" || retried.status === "ready").toBe(true);
        yield* flush;

        const ready0 = yield* queue.request(0);
        expect(ready0.status).toBe("ready");

        const session2 = [makeFrame(0, "t2-0")];
        const nextStatus = yield* queue.annotate(session2);
        expect(nextStatus.recentImages[0]?.previewState).toBe("processing");
        yield* flush;

        const refreshed0 = yield* queue.request(0);
        expect(refreshed0).toEqual({
          status: "ready",
          jpegBase64: Buffer.from([0, generation]).toString("base64"),
        });
      }),
  );

  it.effect("evicts least recently used frames once cache exceeds maxCached", () =>
    Effect.gen(function* () {
      let fetches = 0;
      const queue = yield* makeObservatoryImageQueue(
        (index) =>
          Effect.sync(() => {
            fetches++;
            return Uint8Array.from([index]);
          }),
        { maxCached: 2, autoQueueLatest: 0, interFrameDelayMs: 0 },
      );

      yield* queue.annotate([makeFrame(0), makeFrame(1), makeFrame(2)]);
      yield* queue.request(0);
      yield* flush;
      yield* queue.request(1);
      yield* flush;
      expect((yield* queue.request(0)).status).toBe("ready");

      yield* queue.request(2);
      yield* flush;

      expect(fetches).toBe(3);
      expect((yield* queue.request(0)).status).toBe("ready");
      expect((yield* queue.request(2)).status).toBe("ready");
      expect(fetches).toBe(3);

      const evicted = yield* queue.request(1);
      expect(evicted.status).toBe("processing");
      yield* flush;
      expect(fetches).toBe(4);
    }),
  );
});
