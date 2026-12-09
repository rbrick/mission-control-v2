import { frameFit, targetPreviewUrl } from "@mission-control/protocol/framing";
import type {
  ObservatoryTargetCandidate,
  ObservatoryTargetKind,
} from "@mission-control/protocol/targets";
import { Crosshair, MessageSquarePlus, Navigation } from "lucide-react-native";
import * as React from "react";
import { Image, Platform, View } from "react-native";

import { Button } from "../../components/ui/button";
import { Text } from "../../components/ui/text";

export const TARGET_KIND_LABELS: Record<ObservatoryTargetKind, string> = {
  galaxy: "Galaxy",
  openCluster: "Open cluster",
  globularCluster: "Globular cluster",
  clusterNebula: "Cluster and nebula",
  planetary: "Planetary nebula",
  emission: "Emission nebula",
  reflection: "Reflection nebula",
  nebula: "Nebula",
  dark: "Dark nebula",
  snr: "Supernova remnant",
};

/** Agent-facing text, so it stays in English like the rest of the prompt it joins. */
export const imageTargetPrompt = (target: ObservatoryTargetCandidate) =>
  `Plan tonight's imaging of ${target.name ? `${target.name} (${target.id})` : target.id} at RA ${target.raDeg.toFixed(4)}°, Dec ${target.decDeg.toFixed(4)}°.`;

/** Target cards with a DSS2 preview at the rig's framing, for picking what to image. */
export const TargetGrid = React.memo(function TargetGrid({
  targets,
  fov,
  busy,
  canSlew,
  onFrame,
  onImage,
  onSlew,
}: {
  readonly targets: ReadonlyArray<ObservatoryTargetCandidate>;
  readonly fov: { readonly widthDeg: number; readonly heightDeg: number } | undefined;
  readonly busy: boolean;
  readonly canSlew: boolean;
  readonly onFrame: (target: ObservatoryTargetCandidate) => void;
  readonly onImage: ((target: ObservatoryTargetCandidate) => void) | undefined;
  readonly onSlew: (target: ObservatoryTargetCandidate) => void;
}) {
  const aspect = fov === undefined ? 3 / 2 : fov.widthDeg / fov.heightDeg;
  const renderCard = (target: ObservatoryTargetCandidate) => {
    const fit = frameFit(target.fill);
    const previewUri = targetPreviewUrl(target, fov);
    const body = (
      <>
        {Platform.OS === "web" ? (
          <img
            src={previewUri}
            alt={target.name ?? target.id}
            loading="lazy"
            decoding="async"
            style={{
              width: "100%",
              aspectRatio: String(aspect),
              objectFit: "cover",
              display: "block",
              backgroundColor: "#000",
            }}
          />
        ) : (
          <Image
            source={{ uri: previewUri }}
            style={{ width: "100%", aspectRatio: aspect, backgroundColor: "#000" }}
            resizeMode="cover"
          />
        )}
        <View className="gap-1 p-2">
          <Text className="text-sm font-semibold" numberOfLines={1}>
            {target.name ?? target.id}
          </Text>
          <Text className="text-xs text-muted-foreground" numberOfLines={1}>
            {`${target.name ? `${target.id} · ` : ""}${TARGET_KIND_LABELS[target.kind]}`}
          </Text>
          <Text className="text-xs text-muted-foreground">
            {`${Math.round(target.altitudeDeg)}° up · ${(target.minutesUp / 60).toFixed(1)} h left · ${Math.round(target.majorArcmin)}′`}
            {fit === "small" ? " · Small in frame" : fit === "mosaic" ? " · Mosaic" : ""}
          </Text>
          <View className="flex-row flex-wrap gap-1">
            <Button variant="outline" size="sm" onPress={() => onFrame(target)}>
              <Crosshair size={12} color="#a1a1aa" />
              <Text>Frame</Text>
            </Button>
            <Button
              variant="ghost"
              size="sm"
              disabled={busy || !canSlew}
              onPress={() => onSlew(target)}
            >
              <Navigation size={12} color="#a1a1aa" />
              <Text>Slew</Text>
            </Button>
            {onImage ? (
              <Button variant="ghost" size="sm" onPress={() => onImage(target)}>
                <MessageSquarePlus size={12} color="#a1a1aa" />
                <Text>Image this</Text>
              </Button>
            ) : null}
          </View>
        </View>
      </>
    );

    if (Platform.OS === "web") {
      return (
        <div
          key={target.id}
          style={{
            overflow: "hidden",
            borderRadius: 8,
            border: "1px solid var(--color-border)",
            backgroundColor: "var(--color-card)",
            contentVisibility: "auto",
            containIntrinsicSize: "220px 260px",
            contain: "layout style paint",
          }}
        >
          {body}
        </div>
      );
    }

    return (
      <View
        key={target.id}
        className="min-w-44 max-w-72 flex-1 basis-44 overflow-hidden rounded-lg border border-border bg-card"
      >
        {body}
      </View>
    );
  };

  if (Platform.OS === "web") {
    return (
      <div
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fill, minmax(185px, 1fr))",
          gap: 8,
        }}
      >
        {targets.map(renderCard)}
      </div>
    );
  }

  return <View className="flex-row flex-wrap gap-2">{targets.map(renderCard)}</View>;
});
