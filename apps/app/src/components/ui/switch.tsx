import * as React from "react";
import { Animated, PanResponder, Platform, View } from "react-native";

import { cn } from "../../lib/utils";

const TRAVEL = 20; // 48px track − 2×2px padding − 24px thumb
const ON = "#34c759";

export type SwitchProps = {
  readonly checked: boolean;
  readonly onCheckedChange?: (checked: boolean) => void;
  readonly disabled?: boolean;
  /**
   * The device hasn't confirmed yet. Pass the value it's heading to as `checked`: the thumb stays
   * there and the fill pulses until the caller clears this.
   */
  readonly pending?: boolean;
  readonly className?: string;
  readonly accessibilityLabel?: string;
};

/** A switch you can tap or drag. On release it settles on whichever side the thumb is nearer. */
export function Switch({ checked, onCheckedChange, disabled, pending, className, accessibilityLabel }: SwitchProps) {
  const pos = React.useRef(new Animated.Value(checked ? TRAVEL : 0)).current;
  const pulse = React.useRef(new Animated.Value(1)).current;
  const shown = React.useRef(checked);
  const dragging = React.useRef(false);
  const start = React.useRef(0);
  const latest = React.useRef({ checked, onCheckedChange, disabled });
  latest.current = { checked, onCheckedChange, disabled };
  const [held, setHeld] = React.useState(false);

  const settle = React.useCallback(
    (on: boolean) => {
      shown.current = on;
      Animated.spring(pos, { toValue: on ? TRAVEL : 0, useNativeDriver: false, speed: 24, bounciness: 3 }).start();
    },
    [pos],
  );

  // Follow the caller's value; this also slides the thumb back when a change is rejected.
  React.useEffect(() => {
    if (!dragging.current && shown.current !== checked) settle(checked);
  });

  React.useEffect(() => {
    if (!pending) {
      pulse.setValue(1);
      return;
    }
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(pulse, { toValue: 0.4, duration: 800, useNativeDriver: false }),
        Animated.timing(pulse, { toValue: 1, duration: 800, useNativeDriver: false }),
      ]),
    );
    loop.start();
    return () => loop.stop();
  }, [pending, pulse]);

  const commit = React.useCallback(
    (next: boolean) => {
      settle(next);
      if (next !== latest.current.checked) latest.current.onCheckedChange?.(next);
    },
    [settle],
  );

  const responder = React.useMemo(
    () =>
      PanResponder.create({
        onStartShouldSetPanResponder: () => !latest.current.disabled,
        onMoveShouldSetPanResponder: (_, g) => !latest.current.disabled && Math.abs(g.dx) > 2,
        onPanResponderTerminationRequest: () => false,
        onPanResponderGrant: () => {
          dragging.current = true;
          setHeld(true);
          pos.stopAnimation((value) => {
            start.current = value;
          });
        },
        onPanResponderMove: (_, g) => {
          pos.setValue(Math.max(0, Math.min(TRAVEL, start.current + g.dx)));
        },
        onPanResponderRelease: (_, g) => {
          dragging.current = false;
          setHeld(false);
          const moved = Math.abs(g.dx) > 3;
          commit(moved ? start.current + g.dx > TRAVEL / 2 : !shown.current);
        },
        onPanResponderTerminate: () => {
          dragging.current = false;
          setHeld(false);
          settle(latest.current.checked);
        },
      }),
    [commit, pos, settle],
  );

  const fill = Animated.multiply(pos.interpolate({ inputRange: [0, TRAVEL], outputRange: [0, 1] }), pulse);
  const webKeys =
    Platform.OS === "web"
      ? {
          tabIndex: disabled ? -1 : 0,
          onKeyDown: (event: { key: string; preventDefault: () => void }) => {
            if (disabled || (event.key !== " " && event.key !== "Enter")) return;
            event.preventDefault();
            commit(!shown.current);
          },
        }
      : {};

  return (
    <View
      {...responder.panHandlers}
      {...(webKeys as object)}
      accessible
      accessibilityRole="switch"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ checked: pending ? "mixed" : checked, disabled: Boolean(disabled), busy: Boolean(pending) }}
      accessibilityActions={[{ name: "activate" }]}
      onAccessibilityAction={() => !disabled && commit(!shown.current)}
      className={cn(
        "h-7 w-12 shrink-0 justify-center rounded-full bg-zinc-600 px-0.5 web:cursor-grab web:select-none web:focus-visible:outline-none web:focus-visible:ring-2 web:focus-visible:ring-ring",
        held && "web:cursor-grabbing",
        disabled && "opacity-50 web:cursor-not-allowed",
        className,
      )}
      style={{ touchAction: "none" } as object}
    >
      <Animated.View
        pointerEvents="none"
        style={{ position: "absolute", top: 0, right: 0, bottom: 0, left: 0, borderRadius: 999, backgroundColor: ON, opacity: fill }}
      />
      <Animated.View
        pointerEvents="none"
        style={{
          height: 24,
          width: held ? 28 : 24,
          borderRadius: 999,
          backgroundColor: "#ffffff",
          shadowColor: "#000000",
          shadowOpacity: 0.25,
          shadowRadius: 2,
          shadowOffset: { width: 0, height: 1 },
          elevation: 2,
          transform: [{ translateX: held ? Animated.multiply(pos, 0.8) : pos }],
        }}
      />
    </View>
  );
}
