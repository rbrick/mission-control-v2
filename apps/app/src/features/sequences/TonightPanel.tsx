import type { AllocationStrategy, NightPlan } from "@mission-control/protocol/targets";
import * as React from "react";
import { View } from "react-native";

import { Button } from "../../components/ui/button";
import { Text } from "../../components/ui/text";
import { useNode } from "../../state/nodeContext";

export interface PlannedRow {
  readonly filter: string;
  readonly exposureSec: number;
  readonly count: number;
}

const ROLE_LABELS: Record<string, string> = {
  luminance: "luminance",
  red: "red",
  green: "green",
  blue: "blue",
  ha: "Ha",
  oiii: "OIII",
  sii: "SII",
  dualBand: "dual-band",
  broadband: "broadband",
  dark: "dark",
  other: "unlabeled",
};

const clock = (iso: string) =>
  new Date(iso).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

const duration = (minutes: number) => {
  const h = Math.floor(minutes / 60);
  const m = Math.round(minutes % 60);
  return h > 0 ? `${h} h ${m} min` : `${m} min`;
};

/** A set that has luminance and color filters, where the luminance-weighted split applies. */
function weighable(plan: NightPlan["plan"]) {
  const roles = new Set(plan?.exposures.map((e) => e.role));
  return roles.has("luminance") && (roles.has("red") || roles.has("green") || roles.has("blue"));
}

/**
 * Tonight at the rig's site: darkness, when the target is up, the rig's filters and the
 * filter sets it can shoot, and exposure counts that fill the target's window.
 */
export function TonightPanel({
  targetName,
  raDeg,
  decDeg,
  minAltitudeDeg,
  onApply,
}: {
  readonly targetName: string;
  readonly raDeg: number | null;
  readonly decDeg: number | null;
  readonly minAltitudeDeg: number | undefined;
  readonly onApply: (rows: ReadonlyArray<PlannedRow>) => void;
}) {
  const { client, activeRigId } = useNode();
  const [filterSet, setFilterSet] = React.useState<string | undefined>(undefined);
  const [strategy, setStrategy] = React.useState<AllocationStrategy>("even");
  const [night, setNight] = React.useState<NightPlan | null>(null);
  const [error, setError] = React.useState<string | null>(null);

  const hasTarget = raDeg !== null && decDeg !== null;
  React.useEffect(() => {
    if (!client) return;
    const abort = new AbortController();
    const timer = setTimeout(() => {
      client
        .nightPlan(
          {
            ...(hasTarget ? { target: targetName.trim() || "Target", raDeg, decDeg } : {}),
            ...(minAltitudeDeg === undefined ? {} : { minAltitudeDeg }),
            ...(filterSet === undefined ? {} : { filterSet }),
            strategy,
          },
          activeRigId,
          abort.signal,
        )
        .then((next) => {
          setNight(next);
          setError(null);
        })
        .catch((cause: unknown) => {
          if (!abort.signal.aborted) setError(cause instanceof Error ? cause.message : String(cause));
        });
    }, 300);
    return () => {
      clearTimeout(timer);
      abort.abort();
    };
  }, [client, activeRigId, hasTarget, targetName, raDeg, decDeg, minAltitudeDeg, filterSet, strategy]);

  if (error) {
    return (
      <View className="rounded-lg border border-border bg-muted/20 p-2.5">
        <Text className="text-xs text-muted-foreground">Tonight: {error}</Text>
      </View>
    );
  }
  if (!night) return null;

  const plan = night.plan;
  const target = night.target;
  const selectedSet = plan?.filterSet ?? filterSet;
  return (
    <View className="gap-2 rounded-lg border border-border bg-muted/20 p-2.5">
      <Text className="text-sm font-semibold">Tonight</Text>
      <Text className="text-xs">
        {night.dark
          ? `Astronomical dark ${clock(night.dark.start)} – ${clock(night.dark.end)} (${duration(night.dark.minutes)})`
          : "No astronomical darkness tonight"}
        {` · Moon ${Math.round(night.moonIllumination * 100)}%`}
      </Text>
      {target?.window ? (
        <Text className="text-xs">
          {`${target.name} above ${target.minAltitudeDeg}° ${clock(target.window.start)} – ${clock(target.window.end)} (${duration(target.window.minutes)})`}
          {target.peakAltitudeDeg === null ? "" : `, peaks at ${Math.round(target.peakAltitudeDeg)}°`}
          {`, ${target.moonSeparationDeg}° from the Moon`}
        </Text>
      ) : null}
      {night.problem ? <Text className="text-xs text-destructive">{night.problem}</Text> : null}
      {night.filters.length > 0 || night.sensor ? (
        <Text className="text-xs text-muted-foreground">
          {night.sensor ? `${night.sensor === "mono" ? "Mono" : "Color"} camera` : "Camera type unknown"}
          {night.filters.length > 0
            ? ` · ${night.filters.map((f) => `${f.name} (${ROLE_LABELS[f.role] ?? f.role})`).join(", ")}`
            : ""}
        </Text>
      ) : null}

      {night.suggestions.length > 0 ? (
        <View className="flex-row flex-wrap items-center gap-1">
          {night.suggestions.map((set) => (
            <Button
              key={set.id}
              size="sm"
              variant={selectedSet === set.id ? "default" : "outline"}
              onPress={() => setFilterSet(set.id)}
            >
              <Text>{set.label}</Text>
            </Button>
          ))}
        </View>
      ) : null}

      {plan ? (
        <>
          <View className="flex-row flex-wrap items-center gap-1">
            <Text className="text-xs text-muted-foreground">Split:</Text>
            <Button size="sm" variant={strategy === "even" ? "default" : "outline"} onPress={() => setStrategy("even")}>
              <Text>Even</Text>
            </Button>
            <Button
              size="sm"
              variant={strategy === "lumWeighted" ? "default" : "outline"}
              disabled={!weighable(plan)}
              onPress={() => setStrategy("lumWeighted")}
            >
              <Text>Luminance 3:1:1:1</Text>
            </Button>
          </View>
          <View className="flex-row flex-wrap items-center gap-2">
            <Text className="flex-1 text-xs">
              {plan.exposures
                .map((e) => `${e.filter ?? "No filter"} ${e.count} × ${e.exposureSec} s`)
                .join(" · ")}
              {` = ${duration(plan.imagingMinutes)}`}
            </Text>
            <Button
              size="sm"
              onPress={() =>
                onApply(
                  plan.exposures.map((e) => ({
                    filter: e.filter ?? "",
                    exposureSec: e.exposureSec,
                    count: e.count,
                  })),
                )
              }
            >
              <Text>Use this plan</Text>
            </Button>
          </View>
        </>
      ) : null}
    </View>
  );
}
