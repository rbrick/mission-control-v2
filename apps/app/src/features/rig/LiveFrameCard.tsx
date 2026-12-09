import type { ObservatoryStatus } from "@mission-control/protocol/observatory";
import { ImageOff } from "lucide-react-native";
import { ActivityIndicator, Image, Platform, View } from "react-native";

import { Button } from "../../components/ui/button";
import { Text } from "../../components/ui/text";
import { ago } from "../../lib/rigStatus";
import { useNode } from "../../state/nodeContext";
import { useFrameImage } from "../../state/useFrameImage";

/** The latest frame, big, with what the sequence is doing under it. */
export function LiveFrameCard({
  status,
  onOpenPlan,
}: {
  readonly status: ObservatoryStatus;
  readonly onOpenPlan: () => void;
}) {
  const { client, activeRigId } = useNode();
  const last = status.recentImages?.at(-1);
  const { image, retry } = useFrameImage(client, activeRigId, last?.index);
  const sequence = status.sequence;

  return (
    <View className="overflow-hidden rounded-2xl border border-border bg-card">
      <View className="bg-black" style={{ aspectRatio: 3 / 2 }}>
        {image?.state === "ready" ? (
          Platform.OS === "web" ? (
            <img
              src={image.uri}
              alt={last?.targetName || "Latest frame"}
              decoding="async"
              style={{ width: "100%", height: "100%", objectFit: "contain", display: "block" }}
            />
          ) : (
            <Image source={{ uri: image.uri }} resizeMode="contain" style={{ width: "100%", height: "100%" }} />
          )
        ) : (
          <View className="flex-1 items-center justify-center gap-2 px-6">
            {image?.state === "loading" ? (
              <>
                <ActivityIndicator color="#71717a" />
                <Text className="text-xs text-zinc-500">{image.label}</Text>
              </>
            ) : image?.state === "failed" ? (
              <>
                <Text className="text-center text-xs text-zinc-400">{image.label}</Text>
                <Button variant="secondary" size="sm" onPress={retry}>
                  <Text>Retry</Text>
                </Button>
              </>
            ) : (
              <>
                <ImageOff size={20} color="#52525b" />
                <Text className="text-xs text-zinc-500">No frames this session yet</Text>
              </>
            )}
          </View>
        )}
        {last ? (
          <View className="absolute bottom-0 left-0 right-0 flex-row items-center justify-between gap-3 bg-black/55 px-4 py-2.5">
            <Text className="flex-1 text-xs text-zinc-200" numberOfLines={1}>
              <Text className="text-xs font-semibold text-white">{last.targetName || last.imageType}</Text>
              {"   "}
              {[
                last.filter && `${last.filter} · ${last.exposureSec}s`,
                last.hfr ? `HFR ${last.hfr.toFixed(2)}` : undefined,
                last.stars !== undefined && last.stars >= 0 ? `${last.stars} stars` : undefined,
              ]
                .filter(Boolean)
                .join("   ")}
            </Text>
            <Text className="text-xs text-zinc-300">{ago(last.takenAt)}</Text>
          </View>
        ) : null}
      </View>
      <View className="flex-row items-center justify-between gap-3 px-4 py-3">
        <Text className="flex-1 text-sm" numberOfLines={1}>
          {sequence?.running ? (
            <>
              <Text className="text-sm font-semibold">{sequence.loadedName ?? "Sequence"}</Text>
              <Text className="text-sm text-muted-foreground">
                {sequence.runningPath.length > 1 ? `  ${sequence.runningPath.slice(1).join(" › ")}` : "  running"}
              </Text>
            </>
          ) : sequence?.loadedName ? (
            <>
              <Text className="text-sm font-semibold">{sequence.loadedName}</Text>
              <Text className="text-sm text-muted-foreground">  loaded, not running</Text>
            </>
          ) : (
            <Text className="text-sm text-muted-foreground">Nothing planned</Text>
          )}
        </Text>
        <Button variant="outline" size="sm" onPress={onOpenPlan}>
          <Text>{sequence?.loadedName ? "Edit plan" : "Plan"}</Text>
        </Button>
      </View>
    </View>
  );
}
