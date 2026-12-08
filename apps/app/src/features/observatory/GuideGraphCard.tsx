import type { ObservatoryGuiding } from "@mission-control/protocol/observatory";
import { Activity } from "lucide-react-native";
import * as React from "react";
import { View } from "react-native";
import Svg, { Line, Path } from "react-native-svg";

import { Badge } from "../../components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "../../components/ui/card";
import { Text } from "../../components/ui/text";
import { useNode } from "../../state/nodeContext";

const SVG_WIDTH = 320;
const SVG_HEIGHT = 120;
const GUIDING_POLL_MS = 6_000;

function buildPath(values: ReadonlyArray<number>, limit: number, step: number): string {
  if (values.length === 0) return "";
  return values
    .map((value, index) => {
      const clamped = Math.max(-limit, Math.min(limit, value));
      const x = (index * step).toFixed(1);
      const y = (SVG_HEIGHT / 2 - (clamped / limit) * (SVG_HEIGHT / 2)).toFixed(1);
      return `${index === 0 ? "M" : "L"}${x},${y}`;
    })
    .join(" ");
}

export function GuideGraphCard() {
  const { client, activeRigId, status } = useNode();
  const [guiding, setGuiding] = React.useState<ObservatoryGuiding | null>(null);

  const enabled = Boolean(client && status?.control.state === "online" && status.capabilities?.guiding);

  React.useEffect(() => {
    if (!enabled || !client) {
      setGuiding(null);
      return;
    }
    const abort = new AbortController();
    const read = () => {
      void client
        .guiding(activeRigId, abort.signal)
        .then((res) => {
          if (!abort.signal.aborted) setGuiding(res.guiding ?? null);
        })
        .catch(() => undefined);
    };
    read();
    const timer = setInterval(read, GUIDING_POLL_MS);
    return () => {
      abort.abort();
      clearInterval(timer);
    };
  }, [client, activeRigId, enabled]);

  if (!enabled || guiding === null) return null;

  const { steps, rmsArcsec } = guiding;
  const peak = Math.max(
    ...steps.flatMap((step) => [Math.abs(step.raArcsec), Math.abs(step.decArcsec)]),
    0,
  );
  const limit = Math.max(2, Math.ceil(peak));
  const stepWidth = steps.length > 1 ? SVG_WIDTH / (steps.length - 1) : 0;
  const raPath = buildPath(
    steps.map((point) => point.raArcsec),
    limit,
    stepWidth,
  );
  const decPath = buildPath(
    steps.map((point) => point.decArcsec),
    limit,
    stepWidth,
  );

  return (
    <Card>
      <CardHeader className="flex-row items-center justify-between gap-2 pb-3">
        <View className="flex-row items-center gap-2">
          <Activity size={16} color="#a1a1aa" />
          <CardTitle>Guiding</CardTitle>
        </View>
        {guiding.state ? (
          <Badge variant="secondary">
            <Text>{guiding.state}</Text>
          </Badge>
        ) : null}
      </CardHeader>
      <CardContent className="gap-3">
        <View className="flex-row flex-wrap items-center gap-4">
          <View className="flex-row items-center gap-1.5">
            <View className="h-0.5 w-3 rounded" style={{ backgroundColor: "#38bdf8" }} />
            <Text className="text-xs">{`RA ${rmsArcsec.ra.toFixed(2)}"`}</Text>
          </View>
          <View className="flex-row items-center gap-1.5">
            <View className="h-0.5 w-3 rounded" style={{ backgroundColor: "#f43f5e" }} />
            <Text className="text-xs">{`Dec ${rmsArcsec.dec.toFixed(2)}"`}</Text>
          </View>
          <Text className="text-xs text-muted-foreground">
            {`Total RMS ${rmsArcsec.total.toFixed(2)}"`}
          </Text>
        </View>
        <View className="overflow-hidden rounded-lg border border-border bg-muted/40 p-1">
          <Svg viewBox={`0 0 ${SVG_WIDTH} ${SVG_HEIGHT}`} width="100%" height={120} preserveAspectRatio="none">
            <Line
              x1={0}
              x2={SVG_WIDTH}
              y1={SVG_HEIGHT / 2}
              y2={SVG_HEIGHT / 2}
              stroke="#71717a"
              strokeOpacity={0.4}
              strokeWidth={1}
            />
            {steps.map((point, index) =>
              point.dither ? (
                <Line
                  key={index}
                  x1={index * stepWidth}
                  x2={index * stepWidth}
                  y1={0}
                  y2={SVG_HEIGHT}
                  stroke="#71717a"
                  strokeOpacity={0.5}
                  strokeDasharray="3 3"
                  strokeWidth={1}
                />
              ) : null,
            )}
            {raPath ? <Path d={raPath} fill="none" stroke="#38bdf8" strokeWidth={1.5} vectorEffect="non-scaling-stroke" /> : null}
            {decPath ? <Path d={decPath} fill="none" stroke="#f43f5e" strokeWidth={1.5} vectorEffect="non-scaling-stroke" /> : null}
          </Svg>
        </View>
      </CardContent>
    </Card>
  );
}
