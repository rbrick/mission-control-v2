import type { ObservatorySequenceStep, ObservatoryStatus } from "@discovery/protocol/observatory";
import { Check, Minus, X } from "lucide-react-native";
import * as React from "react";
import { View } from "react-native";
import Svg, { Circle } from "react-native-svg";

import { Button } from "../../components/ui/button";
import { Text } from "../../components/ui/text";
import { cn } from "../../lib/utils";

const GREEN = "#4ade80";
const AMBER = "#f59e0b";
const RED = "#f87171";
const MUTED = "#52525b";

/** NINA's sequence areas, named for what happens in them. */
const AREA_LABELS: Record<string, string> = { start: "Startup", targets: "Imaging", end: "Shutdown" };
const areaLabel = (area: string) => AREA_LABELS[area.toLowerCase()] ?? area;

/** A static ring: a running step's share done, or a three-quarter arc when that isn't known. No spinners. */
function ProgressRing({ fraction }: { readonly fraction: number | undefined }) {
  const r = 7.5;
  const c = 2 * Math.PI * r;
  const shown = fraction === undefined ? 0.75 : Math.max(0.06, Math.min(1, fraction));
  return (
    <Svg width={18} height={18} viewBox="0 0 18 18">
      {fraction !== undefined ? <Circle cx={9} cy={9} r={r} stroke={AMBER} strokeOpacity={0.25} strokeWidth={2} fill="none" /> : null}
      <Circle
        cx={9}
        cy={9}
        r={r}
        stroke={AMBER}
        strokeWidth={2}
        fill="none"
        strokeLinecap="round"
        strokeDasharray={`${c * shown} ${c}`}
        transform="rotate(-90 9 9)"
      />
    </Svg>
  );
}

function StepIcon({ step }: { readonly step: ObservatorySequenceStep }) {
  switch (step.state) {
    case "done":
      return <Check size={16} color={GREEN} strokeWidth={2.5} />;
    case "running":
      return <ProgressRing fraction={step.total ? (step.completed ?? 0) / step.total : undefined} />;
    case "failed":
      return <X size={16} color={RED} strokeWidth={2.5} />;
    case "skipped":
      return <Minus size={16} color={MUTED} strokeWidth={2.5} />;
    default:
      return <View className="size-[16px] rounded-full border-2 border-zinc-700" />;
  }
}

function stepDetail(step: ObservatorySequenceStep): string | undefined {
  if (step.state === "failed") return "failed";
  if (step.state === "skipped") return "skipped";
  if (step.total !== undefined) return `${step.completed ?? 0} / ${step.total}`;
  return undefined;
}

function StepRow({ step, dense }: { readonly step: ObservatorySequenceStep; readonly dense?: boolean }) {
  const running = step.state === "running";
  const detail = stepDetail(step);
  return (
    <View
      className={cn("flex-row items-center gap-3 px-4", dense ? "h-9" : "h-11", running && "bg-muted/60")}
      accessibilityLabel={`${step.name}, ${step.state}${detail ? `, ${detail}` : ""}`}
    >
      <View className="w-[18px] items-center">
        <StepIcon step={step} />
      </View>
      <Text
        numberOfLines={1}
        className={cn(
          "flex-1 text-sm",
          step.state === "pending" || step.state === "skipped" ? "text-muted-foreground" : "text-foreground",
          running && "font-medium",
        )}
      >
        {step.name}
      </Text>
      {detail ? (
        <Text
          className={cn("font-mono text-xs", step.state === "failed" ? "text-red-400" : "text-muted-foreground")}
          style={{ fontVariant: ["tabular-nums"] }}
        >
          {detail}
        </Text>
      ) : null}
    </View>
  );
}

/** Where the night is: the running step, else the first not yet done (or the last, once finished). */
function focusIndex(steps: ReadonlyArray<ObservatorySequenceStep>): number {
  const running = steps.findIndex((s) => s.state === "running");
  if (running >= 0) return running;
  const next = steps.findIndex((s) => s.state === "pending");
  return next >= 0 ? next : steps.length - 1;
}

/** "Step 6 of 9", "Ready · 9 steps", "Finished", or "Stopped at step 6". */
export function stepsSummary(steps: ReadonlyArray<ObservatorySequenceStep>, running: boolean): string {
  const at = focusIndex(steps);
  const started = steps.some((s) => s.state !== "pending");
  if (running) return `Step ${at + 1} of ${steps.length}`;
  if (!started) return `Ready · ${steps.length} steps`;
  if (steps.every((s) => s.state !== "pending" && s.state !== "running")) {
    return steps.some((s) => s.state === "failed") ? "Finished with errors" : "Finished";
  }
  return `Stopped at step ${at + 1} of ${steps.length}`;
}

/** Every step of the loaded sequence, grouped by part of the night. Shown under the Plan tab. */
export function SequenceStepsCard({ sequence }: { readonly sequence: NonNullable<ObservatoryStatus["sequence"]> }) {
  const steps = sequence.steps ?? [];
  if (steps.length === 0) return null;
  const groups: Array<{ area: string | undefined; steps: ObservatorySequenceStep[] }> = [];
  for (const step of steps) {
    const last = groups.at(-1);
    if (last && last.area === step.area) last.steps.push(step);
    else groups.push({ area: step.area, steps: [step] });
  }
  return (
    <View className="overflow-hidden rounded-2xl border border-border bg-card">
      <View className="flex-row items-center justify-between gap-3 px-4 pb-2 pt-4">
        <Text className="flex-1 text-sm font-semibold" numberOfLines={1}>
          {sequence.loadedName ?? "Sequence"}
        </Text>
        <Text className="text-xs text-muted-foreground">{stepsSummary(steps, sequence.running)}</Text>
      </View>
      {groups.map((group, i) => (
        <View key={`${group.area ?? ""}-${i}`} className="pb-2">
          {group.area && groups.length > 1 ? (
            <Text className="px-4 pb-1 pt-2 text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
              {areaLabel(group.area)}
            </Text>
          ) : null}
          {group.steps.map((step, j) => (
            <StepRow key={`${step.name}-${j}`} step={step} />
          ))}
        </View>
      ))}
    </View>
  );
}

const PREVIEW_ROWS = 3;

/**
 * Three steps around where the night is, for the Live tab: the one before, the current one, and
 * the next. Always three rows tall so the card doesn't jump as steps finish.
 */
export function SequenceStepsPreview({
  sequence,
  onOpenPlan,
}: {
  readonly sequence: NonNullable<ObservatoryStatus["sequence"]>;
  readonly onOpenPlan: () => void;
}) {
  const steps = sequence.steps ?? [];
  if (steps.length === 0) return null;
  const at = focusIndex(steps);
  const start = Math.max(0, Math.min(at - 1, steps.length - PREVIEW_ROWS));
  const shown = steps.slice(start, start + PREVIEW_ROWS);
  return (
    <View className="border-t border-border">
      <View className="flex-row items-center justify-between gap-3 px-4 pb-1 pt-3">
        <Text className="flex-1 text-sm" numberOfLines={1}>
          <Text className="text-sm font-semibold">{sequence.loadedName ?? "Sequence"}</Text>
          <Text className="text-sm text-muted-foreground">{`  ${stepsSummary(steps, sequence.running)}`}</Text>
        </Text>
        <Button variant="outline" size="sm" onPress={onOpenPlan}>
          <Text>View plan</Text>
        </Button>
      </View>
      <View className="pb-2" style={{ minHeight: PREVIEW_ROWS * 36 + 8 }}>
        {shown.map((step, i) => (
          <StepRow key={`${start + i}`} step={step} dense />
        ))}
      </View>
    </View>
  );
}
