import { View } from "react-native";

import type { Tone } from "../lib/rigStatus";
import { cn } from "../lib/utils";
import { Text } from "./ui/text";

const DOT: Record<Tone, string> = {
  good: "bg-success",
  busy: "bg-warning",
  idle: "bg-muted-foreground",
  bad: "bg-destructive",
};

const TEXT: Record<Tone, string> = {
  good: "text-success",
  busy: "text-warning",
  idle: "text-muted-foreground",
  bad: "text-destructive",
};

export function StatusDot({ tone, className }: { readonly tone: Tone; readonly className?: string }) {
  return <View className={cn("size-2 rounded-full", DOT[tone], className)} />;
}

/** A rig's state as a small pill; `overlay` sits on top of a frame. */
export function StatusPill({
  tone,
  label,
  overlay = false,
}: {
  readonly tone: Tone;
  readonly label: string;
  readonly overlay?: boolean;
}) {
  return (
    <View
      className={cn(
        "flex-row items-center gap-1.5 self-start rounded-full px-2.5 py-1",
        overlay ? "bg-black/60" : "bg-muted",
      )}
    >
      {tone === "idle" ? null : <StatusDot tone={tone} className="size-1.5" />}
      <Text className={cn("text-xs font-medium", tone === "idle" && overlay ? "text-zinc-300" : TEXT[tone])}>
        {label}
      </Text>
    </View>
  );
}
