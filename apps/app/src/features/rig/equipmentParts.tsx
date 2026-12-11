import { AlertCircle, Check, Lightbulb, Lock, LockOpen, Minus, Plus, Square } from "lucide-react-native";
import * as React from "react";
import { Animated, Easing, Pressable, TextInput, View } from "react-native";

import { Text } from "../../components/ui/text";
import { cn } from "../../lib/utils";
import type { Dot, LightWarning } from "./equipmentReadings";

const AMBER = "#f59e0b";
const RED = "#f87171";

function usePulse(active: boolean) {
  const value = React.useRef(new Animated.Value(1)).current;
  React.useEffect(() => {
    if (!active) {
      value.setValue(1);
      return;
    }
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(value, { toValue: 0.35, duration: 700, useNativeDriver: false }),
        Animated.timing(value, { toValue: 1, duration: 700, useNativeDriver: false }),
      ]),
    );
    loop.start();
    return () => loop.stop();
  }, [active, value]);
  return value;
}

const DOT_CLASS: Record<Dot, string> = {
  idle: "bg-zinc-600",
  ok: "bg-[#34c759]",
  busy: "bg-amber-500",
  bad: "bg-red-500",
};

/** The fixed-height second line of a device row: one dot, one line of text, never wraps. */
export function StatusLine({
  dot,
  text,
  error,
  light,
  lightPct,
}: {
  readonly dot: Dot;
  readonly text: string;
  readonly error?: string | undefined;
  readonly light?: LightWarning | undefined;
  readonly lightPct?: number | undefined;
}) {
  const shown: Dot = error ? "bad" : dot;
  const opacity = usePulse(shown === "busy");
  return (
    <View className="mt-0.5 h-[17px] min-w-0 flex-row items-center gap-1.5" accessibilityLiveRegion="polite">
      <Animated.View style={{ opacity }}>
        <View className={cn("size-[7px] rounded-full", DOT_CLASS[shown])} />
      </Animated.View>
      <Text numberOfLines={1} className={cn("shrink text-xs", error ? "text-red-400" : "text-muted-foreground")}>
        {error ?? text}
      </Text>
      {!error && light && light !== "none" ? <LightChip warning={light} pct={lightPct} /> : null}
    </View>
  );
}

function LightChip({ warning, pct }: { readonly warning: Exclude<LightWarning, "none">; readonly pct?: number | undefined }) {
  const exposed = warning === "exposed";
  return (
    <View className={cn("h-[17px] flex-row items-center gap-1 rounded-full px-1.5", exposed ? "bg-red-500/25" : "bg-amber-500/15")}>
      <Lightbulb size={10} color={exposed ? RED : AMBER} />
      <Text className={cn("text-[11px] font-medium", exposed ? "text-red-300" : "text-amber-500")}>
        {exposed ? `Light on${pct === undefined ? "" : ` · ${pct}%`}` : `Light${pct === undefined ? " on" : ` ${pct}%`}`}
      </Text>
    </View>
  );
}

/** Tints the device icon when the flat panel's light needs attention. */
export function iconTint(light: LightWarning | undefined) {
  if (light === "exposed") return { box: "bg-red-500/25 border border-red-500/50", color: RED };
  if (light === "flats") return { box: "bg-amber-500/15", color: AMBER };
  return { box: "bg-muted", color: "#a1a1aa" };
}

/** A thin bar on the button's bottom edge. Fills when progress is known, sweeps when it isn't. */
function ProgressHairline({ progress }: { readonly progress?: number | undefined }) {
  const sweep = React.useRef(new Animated.Value(0)).current;
  const known = progress !== undefined;
  React.useEffect(() => {
    if (known) return;
    const loop = Animated.loop(
      Animated.timing(sweep, { toValue: 1, duration: 1400, easing: Easing.inOut(Easing.ease), useNativeDriver: false }),
    );
    loop.start();
    return () => loop.stop();
  }, [known, sweep]);
  return (
    <View pointerEvents="none" className="absolute bottom-[3px] left-2.5 right-2.5 h-[2px] overflow-hidden rounded-full bg-foreground/10">
      {known ? (
        <View className="h-full rounded-full bg-foreground/60" style={{ width: `${Math.round(Math.max(0, Math.min(1, progress)) * 100)}%` }} />
      ) : (
        <Animated.View
          style={{
            position: "absolute",
            height: "100%",
            width: "35%",
            borderRadius: 999,
            backgroundColor: "rgba(250, 250, 250, 0.6)",
            left: sweep.interpolate({ inputRange: [0, 1], outputRange: ["-35%", "100%"] }),
          }}
        />
      )}
    </View>
  );
}

export type RowActionState =
  | { readonly kind: "idle"; readonly label: string; readonly onPress: () => void; readonly disabled?: boolean }
  | { readonly kind: "busy"; readonly label: string; readonly progress?: number | undefined; readonly onStop?: (() => void) | undefined }
  | { readonly kind: "done" }
  | { readonly kind: "retry"; readonly onPress: () => void };

const ACTION_BOX =
  "relative h-8 w-32 shrink-0 flex-row items-center justify-center gap-1.5 rounded-lg border border-foreground/15 px-2";

/** The row's one button. Fixed width, so a label change never moves anything. */
export function RowAction({ state }: { readonly state: RowActionState | null }) {
  const [hover, setHover] = React.useState(false);
  if (!state) return <View className="w-36 shrink-0" />;
  switch (state.kind) {
    case "idle":
      return (
        <Pressable
          accessibilityRole="button"
          disabled={state.disabled}
          onPress={state.onPress}
          className={cn(ACTION_BOX, "active:bg-accent web:hover:bg-accent", state.disabled && "opacity-40")}
        >
          <Text numberOfLines={1} className="text-xs font-medium">{state.label}</Text>
        </Pressable>
      );
    case "busy": {
      const stopping = Boolean(state.onStop) && hover;
      return (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={state.onStop ? `${state.label}. Press to stop.` : state.label}
          accessibilityState={{ busy: true }}
          disabled={!state.onStop}
          onPress={state.onStop}
          onHoverIn={() => setHover(true)}
          onHoverOut={() => setHover(false)}
          className={cn(ACTION_BOX, state.onStop && "web:cursor-pointer")}
        >
          {stopping ? (
            <>
              <Square size={11} color={RED} />
              <Text className="text-xs font-medium text-red-400">Stop</Text>
            </>
          ) : (
            <>
              <Text numberOfLines={1} className="text-xs font-medium text-muted-foreground">{state.label}</Text>
              <ProgressHairline progress={state.progress} />
            </>
          )}
        </Pressable>
      );
    }
    case "done":
      return (
        <View className={cn(ACTION_BOX, "border-[#34c759]/40")}>
          <Check size={13} color="#34c759" />
          <Text className="text-xs font-medium text-[#34c759]">Done</Text>
        </View>
      );
    case "retry":
      return (
        <Pressable accessibilityRole="button" onPress={state.onPress} className={cn(ACTION_BOX, "border-red-500/45 web:hover:bg-accent")}>
          <AlertCircle size={13} color={RED} />
          <Text className="text-xs font-medium text-red-400">Retry</Text>
        </Pressable>
      );
  }
}

/** A small secondary button for the expanded controls. */
export function SmallButton({
  label,
  onPress,
  disabled,
  destructive,
}: {
  readonly label: string;
  readonly onPress: () => void;
  readonly disabled?: boolean;
  readonly destructive?: boolean;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      disabled={disabled}
      onPress={onPress}
      className={cn("h-8 items-center justify-center rounded-lg border border-foreground/15 px-3 active:bg-accent web:hover:bg-accent", disabled && "opacity-40")}
    >
      <Text className={cn("text-xs font-medium", destructive && "text-red-400")}>{label}</Text>
    </Pressable>
  );
}

/** Pick one of a few values, e.g. step sizes. */
export function Segmented<T extends string | number>({
  options,
  value,
  onChange,
}: {
  readonly options: ReadonlyArray<{ readonly value: T; readonly label: string }>;
  readonly value: T;
  readonly onChange: (value: T) => void;
}) {
  return (
    <View className="h-8 flex-row rounded-lg bg-muted p-[3px]" accessibilityRole="radiogroup">
      {options.map((option) => {
        const selected = option.value === value;
        return (
          <Pressable
            key={String(option.value)}
            accessibilityRole="radio"
            accessibilityState={{ checked: selected }}
            onPress={() => onChange(option.value)}
            className={cn("justify-center rounded-md px-2.5", selected && "bg-zinc-700 shadow-sm")}
          >
            <Text className={cn("text-xs font-medium", selected ? "text-foreground" : "text-muted-foreground")}>{option.label}</Text>
          </Pressable>
        );
      })}
    </View>
  );
}

/**
 * − value +. Hold − or + to repeat; tap the value to type one. `onStep` fires per step and
 * `onSubmit` when a typed value is committed; the caller decides when to send.
 */
export function Stepper({
  value,
  onStep,
  onSubmit,
  pending,
  disabled,
  accessibilityLabel,
  width = "w-20",
}: {
  readonly value: string;
  readonly onStep: (direction: -1 | 1) => void;
  readonly onSubmit: (text: string) => void;
  readonly pending?: boolean;
  readonly disabled?: boolean;
  readonly accessibilityLabel: string;
  readonly width?: string;
}) {
  const [draft, setDraft] = React.useState<string | null>(null);
  const timer = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const stepRef = React.useRef(onStep);
  stepRef.current = onStep;

  const stopRepeat = () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
  };
  React.useEffect(() => stopRepeat, []);
  const startRepeat = (direction: -1 | 1) => {
    stepRef.current(direction);
    let delay = 380;
    const repeat = () => {
      stepRef.current(direction);
      delay = Math.max(70, delay * 0.82);
      timer.current = setTimeout(repeat, delay);
    };
    timer.current = setTimeout(repeat, delay);
  };
  const commit = () => {
    if (draft !== null) onSubmit(draft);
    setDraft(null);
  };

  const button = (direction: -1 | 1) => (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${direction < 0 ? "Decrease" : "Increase"} ${accessibilityLabel}`}
      disabled={disabled}
      onPressIn={() => startRepeat(direction)}
      onPressOut={stopRepeat}
      className="w-9 items-center justify-center active:bg-accent web:hover:bg-accent web:select-none"
    >
      {direction < 0 ? <Minus size={14} color="#fafafa" /> : <Plus size={14} color="#fafafa" />}
    </Pressable>
  );

  return (
    <View className={cn("h-8 flex-row overflow-hidden rounded-lg border border-foreground/15", disabled && "opacity-40")}>
      {button(-1)}
      <TextInput
        accessibilityLabel={accessibilityLabel}
        editable={!disabled}
        value={draft ?? value}
        onFocus={() => setDraft(value)}
        onChangeText={setDraft}
        onBlur={commit}
        onSubmitEditing={commit}
        selectTextOnFocus
        keyboardType="numbers-and-punctuation"
        returnKeyType="done"
        className={cn(
          "border-x border-border text-center text-[13px] font-medium web:outline-none",
          width,
          pending ? "text-amber-500" : "text-foreground",
        )}
      />
      {button(1)}
    </View>
  );
}

/** Parses typed numbers, accepting a typographic minus and thousands separators. */
export function parseNumber(text: string): number | undefined {
  const n = Number.parseFloat(text.replace(/[−–]/g, "-").replace(/[,\s°]/g, ""));
  return Number.isFinite(n) ? n : undefined;
}

/** How long the unlock button has to be held. */
export const UNLOCK_HOLD_MS = 1_000;

/**
 * The equipment lock's header control, the same size as "Connect all" so swapping them moves
 * nothing. Locked: hold for a second to unlock; the button fills while held and empties if you
 * let go early. Unlocked: one tap locks again.
 */
export function LockButton({ locked, onUnlock, onLock }: { readonly locked: boolean; readonly onUnlock: () => void; readonly onLock: () => void }) {
  const fill = React.useRef(new Animated.Value(0)).current;
  const [holding, setHolding] = React.useState(false);

  const begin = () => {
    setHolding(true);
    Animated.timing(fill, { toValue: 1, duration: UNLOCK_HOLD_MS, easing: Easing.linear, useNativeDriver: false }).start(({ finished }) => {
      if (!finished) return;
      fill.setValue(0);
      setHolding(false);
      onUnlock();
    });
  };
  const cancel = () => {
    setHolding(false);
    Animated.timing(fill, { toValue: 0, duration: 150, useNativeDriver: false }).start();
  };

  if (!locked) {
    return (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Lock equipment controls"
        onPress={onLock}
        className="h-8 w-32 flex-row items-center justify-center gap-1.5 rounded-lg border border-amber-500/40 active:bg-accent web:hover:bg-accent"
      >
        <LockOpen size={13} color="#f59e0b" />
        <Text className="text-xs font-medium text-amber-500">Lock</Text>
      </Pressable>
    );
  }
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel="Unlock equipment controls"
      accessibilityHint="Press and hold for a second"
      onPressIn={begin}
      onPressOut={cancel}
      className="relative h-8 w-32 flex-row items-center justify-center gap-1.5 overflow-hidden rounded-lg border border-foreground/15 web:select-none"
    >
      <Animated.View
        pointerEvents="none"
        style={{
          position: "absolute",
          left: 0,
          top: 0,
          bottom: 0,
          width: fill.interpolate({ inputRange: [0, 1], outputRange: ["0%", "100%"] }),
          backgroundColor: "rgba(250,250,250,0.14)",
        }}
      />
      <Lock size={13} color="#a1a1aa" />
      <Text className="text-xs font-medium">{holding ? "Keep holding" : "Hold to unlock"}</Text>
    </Pressable>
  );
}
