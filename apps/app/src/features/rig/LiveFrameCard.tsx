import type { ObservatoryStatus } from "@discovery/protocol/observatory";
import { ArrowLeftRight, Columns2, Image as ImageIcon, ImageOff, Video, VideoOff } from "lucide-react-native";
import * as React from "react";
import { ActivityIndicator, Pressable, View } from "react-native";

import { FramePreview } from "../../components/FramePreview";
import { Button } from "../../components/ui/button";
import { Text } from "../../components/ui/text";
import { ago } from "../../lib/rigStatus";
import { cn } from "../../lib/utils";
import { loadStagePref, saveStagePref, type StageMode, type StagePref } from "../../lib/viewPrefs";
import { useNode } from "../../state/nodeContext";
import { useFrameImage } from "../../state/useFrameImage";
import { PierCameraPlayer } from "../observatory/PierCameraPlayer";
import { SequenceStepsPreview } from "../sequences/SequenceSteps";

/** Below this card width, split view stacks the two panes instead of putting them side by side. */
const SIDE_BY_SIDE_MIN = 560;

const MODES: ReadonlyArray<{ id: StageMode; label: string; Icon: typeof Video }> = [
  { id: "frame", label: "Frame", Icon: ImageIcon },
  { id: "camera", label: "Pier cam", Icon: Video },
  { id: "split", label: "Split", Icon: Columns2 },
];

function LatestFrame({ status }: { readonly status: ObservatoryStatus }) {
  const { client, activeRigId } = useNode();
  const { image, retry } = useFrameImage(client, activeRigId, status.recentImages);
  const last = image?.state === "ready"
    ? status.recentImages?.find((frame) => frame.index === image.frame.index && frame.takenAt === image.frame.takenAt)
    : undefined;

  return (
    <View className="flex-1 bg-black">
      {image?.state === "ready" ? (
        <FramePreview uri={image.uri} alt={last?.targetName || "Latest frame"} onError={image.onDecodeError} />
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
          <Text className="text-xs text-zinc-300">
            {image?.state === "ready" && image.isFallback ? `Earlier frame · ${ago(last.takenAt)}` : ago(last.takenAt)}
          </Text>
        </View>
      ) : null}
    </View>
  );
}

function PierCam({ pierCamera }: { readonly pierCamera: ObservatoryStatus["pierCamera"] }) {
  const { client, activeRigId } = useNode();
  const resolveStreamUrl = React.useCallback(
    async (signal: AbortSignal) => {
      if (!client) throw new Error("Client unavailable");
      return client.createCameraStreamUrl(activeRigId, signal);
    },
    [client, activeRigId],
  );
  const online = pierCamera.state === "online";

  return (
    <View className="flex-1 bg-black">
      {online ? (
        <PierCameraPlayer fill resolveStreamUrl={resolveStreamUrl} rigId={activeRigId} detail={pierCamera.detail} />
      ) : (
        <View className="flex-1 items-center justify-center gap-2 px-6">
          <VideoOff size={20} color="#52525b" />
          <Text className="text-center text-xs text-zinc-500">{pierCamera.detail ?? "Pier camera is offline"}</Text>
        </View>
      )}
      <View className="absolute left-3 top-3 flex-row items-center gap-1.5 rounded-md bg-black/60 px-2 py-1">
        {online ? <View className="size-1.5 rounded-full bg-red-500" /> : null}
        <Text className="text-[11px] font-medium text-zinc-200">{online ? "Pier cam · live" : "Pier cam"}</Text>
      </View>
    </View>
  );
}

function StageSwitch({
  pref,
  onChange,
}: {
  readonly pref: StagePref;
  readonly onChange: (next: StagePref) => void;
}) {
  return (
    <View className="flex-row items-center justify-between gap-2 border-b border-border px-3 py-2">
      <View className="flex-row rounded-lg bg-muted p-0.5" accessibilityRole="tablist">
        {MODES.map(({ id, label, Icon }) => {
          const active = pref.mode === id;
          return (
            <Pressable
              key={id}
              accessibilityRole="tab"
              accessibilityState={{ selected: active }}
              onPress={() => onChange({ ...pref, mode: id })}
              className={cn(
                "flex-row items-center gap-1.5 rounded-md px-2.5 py-1",
                active ? "bg-background shadow-sm" : "web:hover:bg-background/50",
              )}
            >
              <Icon size={13} color={active ? "#a1a1aa" : "#71717a"} />
              <Text className={cn("text-xs", active ? "font-semibold text-foreground" : "text-muted-foreground")}>
                {label}
              </Text>
            </Pressable>
          );
        })}
      </View>
      {pref.mode === "split" ? (
        <Button
          variant="ghost"
          size="sm"
          accessibilityLabel="Swap sides"
          onPress={() => onChange({ ...pref, swapped: !pref.swapped })}
        >
          <ArrowLeftRight size={13} color="#71717a" />
          <Text>Swap</Text>
        </Button>
      ) : null}
    </View>
  );
}

/**
 * The rig's live stage: the latest frame, the pier camera, or both side by side,
 * with what the sequence is doing under it. The choice is remembered per rig.
 */
export function LiveFrameCard({
  status,
  onOpenPlan,
}: {
  readonly status: ObservatoryStatus;
  readonly onOpenPlan: () => void;
}) {
  const { client, activeRigId } = useNode();
  const sequence = status.sequence;
  const [pref, setPref] = React.useState(() => loadStagePref(activeRigId));
  const [width, setWidth] = React.useState(0);
  React.useEffect(() => setPref(loadStagePref(activeRigId)), [activeRigId]);

  const hasCamera = Boolean(client) && status.pierCamera.state !== "notConfigured";
  const mode: StageMode = hasCamera ? pref.mode : "frame";
  const showFrame = mode !== "camera";
  const showCamera = mode !== "frame";
  const sideBySide = mode === "split" && width >= SIDE_BY_SIDE_MIN;
  const update = (next: StagePref) => {
    setPref(next);
    saveStagePref(activeRigId, next);
  };

  return (
    <View
      className="overflow-hidden rounded-2xl border border-border bg-card"
      onLayout={(e) => setWidth(e.nativeEvent.layout.width)}
    >
      {hasCamera ? <StageSwitch pref={pref} onChange={update} /> : null}
      {/* Panes keep their keys and order so the camera stream isn't restarted on Swap or Split. */}
      <View
        className={cn(
          "gap-px bg-border",
          sideBySide ? (pref.swapped ? "flex-row-reverse" : "flex-row") : pref.swapped ? "flex-col-reverse" : "flex-col",
        )}
      >
        {showFrame ? (
          <View key="frame" style={sideBySide ? { flex: 1, aspectRatio: 4 / 3 } : { aspectRatio: 3 / 2 }}>
            <LatestFrame status={status} />
          </View>
        ) : null}
        {showCamera ? (
          <View key="camera" style={sideBySide ? { flex: 1, aspectRatio: 4 / 3 } : { aspectRatio: 3 / 2 }}>
            <PierCam pierCamera={status.pierCamera} />
          </View>
        ) : null}
      </View>
      {sequence?.steps && sequence.steps.length > 0 ? (
        <SequenceStepsPreview sequence={sequence} onOpenPlan={onOpenPlan} />
      ) : (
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
      )}
    </View>
  );
}
