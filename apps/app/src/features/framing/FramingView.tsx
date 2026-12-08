import {
  fieldOfView,
  project,
  sensorCorners,
  skyCutoutUrl,
  unproject,
  type Framing,
  type PlaneOffset,
  type SkyPoint,
} from "@mission-control/protocol/framing";
import { RotateCcw, RotateCw, Search } from "lucide-react-native";
import * as React from "react";
import { Image, PanResponder, View } from "react-native";
import Svg, { Circle, Polygon, Text as SvgText } from "react-native-svg";

import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { Text } from "../../components/ui/text";
import { useNode } from "../../state/nodeContext";

/** Cutouts are requested square at this size; the overlay shares the same coordinates. */
const VIEW_PX = 600;
const ZOOMS = [1.5, 2.5, 4] as const;
/** A frame dragged this far from the middle recenters the survey image around it. */
const RECENTER_FRACTION = 0.3;

const normalizeAngle = (deg: number) => ((Math.round(deg) % 360) + 360) % 360;

/**
 * Frames a target with the rig's own field of view over DSS2 sky imagery: drag the sensor
 * outline to move the center, and rotate it to set the position angle.
 */
export function FramingView({
  value,
  onChange,
}: {
  readonly value: Framing | null;
  readonly onChange: (framing: Framing) => void;
}) {
  const { client, activeRigId, status } = useNode();
  const fov = status?.optics ? fieldOfView(status.optics) : undefined;
  const [query, setQuery] = React.useState(value?.targetName ?? "");
  const [searching, setSearching] = React.useState(false);
  const [searchError, setSearchError] = React.useState<string | null>(null);
  const [zoom, setZoom] = React.useState<(typeof ZOOMS)[number]>(2.5);
  const [view, setView] = React.useState<SkyPoint | null>(
    value ? { raDeg: value.raDeg, decDeg: value.decDeg } : null,
  );
  const [sizePx, setSizePx] = React.useState(0);

  // The pan responder is created once, so it reads the latest geometry through a ref.
  const latest = React.useRef({ value, view, sizePx, planePerPx: 0, onChange });
  const dragStart = React.useRef<PlaneOffset | null>(null);

  const viewFovDeg = fov ? Math.max(fov.widthDeg, fov.heightDeg) * zoom : 1;
  // Tangent-plane degrees per cutout pixel, matching the cutout's TAN projection.
  const planePerPx = (2 * Math.tan(((viewFovDeg / 2) * Math.PI) / 180)) / (Math.PI / 180) / VIEW_PX;
  latest.current = { value, view, sizePx, planePerPx, onChange };

  const pan = React.useMemo(
    () =>
      PanResponder.create({
        onStartShouldSetPanResponder: () => true,
        onMoveShouldSetPanResponder: () => true,
        onPanResponderGrant: () => {
          const { value: v, view: center } = latest.current;
          dragStart.current = v && center ? project(center, v) : null;
        },
        onPanResponderMove: (_event, gesture) => {
          const { value: v, view: center, sizePx: size, planePerPx: perPx } = latest.current;
          if (!v || !center || !dragStart.current || size === 0) return;
          const scale = VIEW_PX / size;
          const next = unproject(center, {
            east: dragStart.current.east - gesture.dx * scale * perPx,
            north: dragStart.current.north - gesture.dy * scale * perPx,
          });
          latest.current.onChange({ ...v, raDeg: next.raDeg, decDeg: next.decDeg });
        },
        onPanResponderRelease: () => {
          dragStart.current = null;
          const { value: v, view: center, planePerPx: perPx } = latest.current;
          if (!v || !center) return;
          const offset = project(center, v);
          if (Math.hypot(offset.east, offset.north) / perPx > VIEW_PX * RECENTER_FRACTION) {
            setView({ raDeg: v.raDeg, decDeg: v.decDeg });
          }
        },
      }),
    [],
  );

  const search = async () => {
    const name = query.trim();
    if (!name || !client) return;
    setSearching(true);
    setSearchError(null);
    try {
      const target = await client.resolveTarget(name, activeRigId);
      setView({ raDeg: target.raDeg, decDeg: target.decDeg });
      onChange({
        targetName: target.name,
        raDeg: target.raDeg,
        decDeg: target.decDeg,
        positionAngleDeg: value?.positionAngleDeg ?? 0,
      });
    } catch {
      setSearchError("No catalog object matches that name.");
    } finally {
      setSearching(false);
    }
  };

  const searchRow = (
    <View className="flex-row gap-2">
      <Input
        className="flex-1"
        value={query}
        onChangeText={setQuery}
        onSubmitEditing={() => void search()}
        placeholder="Find a target, e.g. M31 or Soul Nebula"
      />
      <Button variant="outline" size="sm" disabled={searching} onPress={() => void search()}>
        <Search size={13} color="#a1a1aa" />
        <Text>Find</Text>
      </Button>
    </View>
  );

  if (fov === undefined || value === null || view === null) {
    return (
      <View className="gap-2">
        {searchRow}
        {searchError ? <Text className="text-xs text-destructive">{searchError}</Text> : null}
        {fov === undefined ? (
          <Text className="text-xs text-muted-foreground">
            The sky preview needs the rig&apos;s camera and focal length. Connect the imaging camera
            and set the telescope&apos;s focal length in the provider&apos;s profile.
          </Text>
        ) : null}
      </View>
    );
  }

  const toPx = (offset: PlaneOffset) => ({
    x: VIEW_PX / 2 - offset.east / planePerPx,
    y: VIEW_PX / 2 - offset.north / planePerPx,
  });
  const frame = { raDeg: value.raDeg, decDeg: value.decDeg };
  const center = toPx(project(view, frame));
  const outline = sensorCorners(fov, value.positionAngleDeg)
    .map((corner) => toPx(project(view, unproject(frame, corner))))
    .map((point) => `${point.x.toFixed(1)},${point.y.toFixed(1)}`)
    .join(" ");
  const rotate = (delta: number) =>
    onChange({ ...value, positionAngleDeg: normalizeAngle(value.positionAngleDeg + delta) });

  return (
    <View className="gap-2">
      {searchRow}
      {searchError ? <Text className="text-xs text-destructive">{searchError}</Text> : null}
      <View
        className="aspect-square w-full max-w-xl overflow-hidden rounded-lg border border-border bg-black"
        onLayout={(event) => setSizePx(event.nativeEvent.layout.width)}
        {...pan.panHandlers}
      >
        <Image
          source={{ uri: skyCutoutUrl(view, viewFovDeg, VIEW_PX) }}
          style={{ position: "absolute", width: "100%", height: "100%" }}
          resizeMode="cover"
        />
        <Svg
          width="100%"
          height="100%"
          viewBox={`0 0 ${VIEW_PX} ${VIEW_PX}`}
          style={{ position: "absolute" }}
          pointerEvents="none"
        >
          <Polygon
            points={outline}
            fill="rgba(239, 68, 68, 0.12)"
            stroke="#ef4444"
            strokeWidth={2}
          />
          <Circle cx={center.x} cy={center.y} r={4} fill="#ef4444" />
          <SvgText x={10} y={24} fill="rgba(255,255,255,0.8)" fontSize={16}>
            N ↑ E ←
          </SvgText>
        </Svg>
      </View>
      <View className="flex-row flex-wrap items-center gap-2">
        <Text className="text-sm">Rotation</Text>
        <Button variant="outline" size="sm" onPress={() => rotate(-15)}>
          <RotateCcw size={13} color="#a1a1aa" />
          <Text>15°</Text>
        </Button>
        <Button variant="outline" size="sm" onPress={() => rotate(-1)}>
          <Text>−1°</Text>
        </Button>
        <Text className="w-12 text-center font-mono text-sm">
          {`${Math.round(value.positionAngleDeg)}°`}
        </Text>
        <Button variant="outline" size="sm" onPress={() => rotate(1)}>
          <Text>+1°</Text>
        </Button>
        <Button variant="outline" size="sm" onPress={() => rotate(15)}>
          <RotateCw size={13} color="#a1a1aa" />
          <Text>15°</Text>
        </Button>
        <View className="ml-auto flex-row gap-1">
          {ZOOMS.map((option) => (
            <Button
              key={option}
              size="sm"
              variant={option === zoom ? "secondary" : "ghost"}
              onPress={() => setZoom(option)}
            >
              <Text>{`${option}×`}</Text>
            </Button>
          ))}
        </View>
      </View>
      <Text className="text-xs text-muted-foreground">
        {`Field ${fov.widthDeg.toFixed(2)}° × ${fov.heightDeg.toFixed(2)}°, ${fov.arcsecPerPx.toFixed(2)}″/px · sky imagery: DSS2 via CDS`}
      </Text>
    </View>
  );
}
