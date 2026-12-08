import type { ObservatoryStatus } from "@mission-control/protocol/observatory";
import { ChevronLeft, ChevronRight, Image as ImageIcon } from "lucide-react-native";
import * as React from "react";
import { ActivityIndicator, Image, Pressable, View } from "react-native";

import { Button } from "../../components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "../../components/ui/card";
import { Text } from "../../components/ui/text";
import { useNode } from "../../state/nodeContext";

type ObservatoryImage = NonNullable<ObservatoryStatus["recentImages"]>[number];

const MAX_CACHED_FRAMES = 32;
const QUEUE_POLL_MS = 1_500;

function frameKey(image: ObservatoryImage): string {
  return `${image.index}:${image.takenAt}`;
}

function formatMeta(image: ObservatoryImage): string {
  const parts: string[] = [];
  if (image.targetName) parts.push(image.targetName);
  if (image.filter) parts.push(image.filter);
  parts.push(`${image.exposureSec}s`);
  if (image.hfr !== undefined && image.hfr > 0) parts.push(`HFR ${image.hfr.toFixed(2)}`);
  if (image.stars !== undefined && image.stars >= 0) parts.push(`${image.stars} stars`);
  return parts.join(" · ");
}

export function FrameHistoryCard({
  images,
}: {
  readonly images: ReadonlyArray<ObservatoryImage>;
}) {
  const { client, activeRigId } = useNode();
  const [cache, setCache] = React.useState<ReadonlyMap<string, string>>(() => new Map());
  const [selectedIndex, setSelectedIndex] = React.useState<number | null>(
    () => images[images.length - 1]?.index ?? null,
  );
  const [historyOpen, setHistoryOpen] = React.useState(false);
  const [retryNonce, setRetryNonce] = React.useState(0);
  const [statusLabel, setStatusLabel] = React.useState<string>("Loading preview...");
  const [failed, setFailed] = React.useState(false);

  const selected =
    (selectedIndex !== null ? images.find((image) => image.index === selectedIndex) : undefined) ??
    images[images.length - 1];
  const selectedPosition = selected
    ? images.findIndex((image) => image.index === selected.index)
    : -1;
  const selectedKey = selected ? frameKey(selected) : null;
  const cachedUri = selectedKey ? cache.get(selectedKey) : undefined;

  const appendCache = React.useCallback((key: string, uri: string) => {
    setCache((prev) => {
      const next = new Map(prev);
      next.delete(key);
      next.set(key, uri);
      while (next.size > MAX_CACHED_FRAMES) {
        const oldest = next.keys().next().value;
        if (oldest === undefined) break;
        next.delete(oldest);
      }
      return next;
    });
  }, []);

  React.useEffect(() => {
    if (!client || selected === undefined || selectedKey === null) return;
    if (cachedUri !== undefined && retryNonce === 0) return;

    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let manualRetry = retryNonce > 0;
    setFailed(false);
    setStatusLabel("Loading preview...");

    const load = () => {
      if (abort.signal.aborted) return;
      const useRetry = manualRetry;
      manualRetry = false;
      void client
        .image(selected.index, { rigId: activeRigId, retry: useRetry, signal: abort.signal })
        .then((res) => {
          if (abort.signal.aborted) return;
          if (res.status === "ready") {
            appendCache(selectedKey, `data:image/jpeg;base64,${res.jpegBase64}`);
            return;
          }
          if (res.status === "failed") {
            setFailed(true);
            setStatusLabel(res.detail);
            return;
          }
          setStatusLabel(`Queued (${res.queuePosition}/${res.queueLength})...`);
          timer = setTimeout(load, QUEUE_POLL_MS);
        })
        .catch(() => {
          if (!abort.signal.aborted) {
            setFailed(true);
            setStatusLabel("Could not load preview image.");
          }
        });
    };

    load();
    return () => {
      abort.abort();
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [client, activeRigId, appendCache, cachedUri, retryNonce, selected, selectedKey]);

  if (selected === undefined) return null;

  const prevFrame = selectedPosition > 0 ? images[selectedPosition - 1] : undefined;
  const nextFrame =
    selectedPosition >= 0 && selectedPosition < images.length - 1
      ? images[selectedPosition + 1]
      : undefined;

  return (
    <Card>
      <CardHeader className="flex-row items-center justify-between gap-2 pb-3">
        <View className="flex-row items-center gap-2">
          <ImageIcon size={16} color="#a1a1aa" />
          <CardTitle>Recent Frames</CardTitle>
        </View>
        <Button
          variant={historyOpen ? "default" : "outline"}
          size="sm"
          onPress={() => setHistoryOpen((prev) => !prev)}
        >
          <Text>{`History (${images.length})`}</Text>
        </Button>
      </CardHeader>
      <CardContent className="gap-3">
        <View
          className="items-center justify-center overflow-hidden rounded-lg border border-border bg-black"
          style={{ height: 240 }}
        >
          {cachedUri ? (
            <Image
              source={{ uri: cachedUri }}
              resizeMode="contain"
              style={{ width: "100%", height: "100%" }}
            />
          ) : failed ? (
            <View className="items-center gap-2 px-4">
              <Text className="text-center text-xs text-white">{statusLabel}</Text>
              <Button variant="secondary" size="sm" onPress={() => setRetryNonce((n) => n + 1)}>
                <Text>Retry</Text>
              </Button>
            </View>
          ) : (
            <View className="items-center gap-2 px-4">
              <ActivityIndicator color="#fafafa" />
              <Text className="text-center text-xs text-white">{statusLabel}</Text>
            </View>
          )}
        </View>

        <View className="flex-row items-center justify-between gap-2">
          <Text className="flex-1 text-xs text-muted-foreground" numberOfLines={2}>
            {`${formatMeta(selected)} · ${selectedPosition + 1}/${images.length}`}
          </Text>
          <View className="flex-row items-center gap-1.5">
            <Button
              variant="outline"
              size="icon"
              disabled={!prevFrame}
              onPress={() => {
                if (prevFrame) setSelectedIndex(prevFrame.index);
              }}
            >
              <ChevronLeft size={15} color="#fafafa" />
            </Button>
            <Button
              variant="outline"
              size="icon"
              disabled={!nextFrame}
              onPress={() => {
                if (nextFrame) setSelectedIndex(nextFrame.index);
              }}
            >
              <ChevronRight size={15} color="#fafafa" />
            </Button>
          </View>
        </View>

        {historyOpen ? (
          <View className="flex-row flex-wrap gap-2">
            {[...images].reverse().map((frame) => {
              const key = frameKey(frame);
              const thumb = cache.get(key);
              const active = frame.index === selected.index;
              return (
                <Pressable
                  key={key}
                  onPress={() => setSelectedIndex(frame.index)}
                  className={
                    active
                      ? "overflow-hidden rounded-lg border-2 border-primary bg-muted/40"
                      : "overflow-hidden rounded-lg border border-border bg-muted/40"
                  }
                  style={{ width: "31%" }}
                >
                  <View className="items-center justify-center bg-black" style={{ height: 56 }}>
                    {thumb ? (
                      <Image
                        source={{ uri: thumb }}
                        resizeMode="cover"
                        style={{ width: "100%", height: "100%" }}
                      />
                    ) : (
                      <ImageIcon size={16} color="#71717a" />
                    )}
                  </View>
                  <View className="px-2 py-1">
                    <Text className="text-xs font-medium" numberOfLines={1}>
                      {`${frame.filter || frame.imageType} ${frame.exposureSec}s`}
                    </Text>
                  </View>
                </Pressable>
              );
            })}
          </View>
        ) : null}
      </CardContent>
    </Card>
  );
}
