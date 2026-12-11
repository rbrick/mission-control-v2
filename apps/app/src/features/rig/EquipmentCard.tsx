import type {
  MountMoveDirection,
  ObservatoryDeviceKind,
  ObservatoryEquipmentCommand,
  ObservatoryStatus,
} from "@discovery/protocol/observatory";
import {
  Camera,
  CloudSun,
  Crosshair,
  Disc3,
  Focus,
  Lightbulb,
  RotateCw,
  ShieldCheck,
  Square,
  Telescope,
  ToggleRight,
  Warehouse,
  type LucideIcon,
} from "lucide-react-native";
import * as React from "react";
import { Pressable, TextInput, View } from "react-native";

import { Button } from "../../components/ui/button";
import { Switch } from "../../components/ui/switch";
import { Text } from "../../components/ui/text";
import { DEVICE_LABEL, deviceReading, splitDevices } from "../../lib/rigStatus";
import { cn } from "../../lib/utils";
import { useNode } from "../../state/nodeContext";
import {
  iconTint,
  LockButton,
  parseNumber,
  RowAction,
  type RowActionState,
  Segmented,
  SmallButton,
  StatusLine,
  Stepper,
} from "./equipmentParts";
import {
  AT_TARGET_C,
  cameraReading,
  filterReading,
  flatPanelReading,
  focuserReading,
  formatTemp,
  guiderPhase,
  guiderReading,
  type LightWarning,
  mountReading,
  type Reading,
  rotatorReading,
} from "./equipmentReadings";
import { useEquipmentActions } from "./useEquipmentActions";
import { useMountMove } from "./useMountMove";

const ICON: Record<ObservatoryDeviceKind, LucideIcon> = {
  mount: Telescope,
  camera: Camera,
  filterWheel: Disc3,
  focuser: Focus,
  rotator: RotateCw,
  guider: Crosshair,
  dome: Warehouse,
  flatPanel: Lightbulb,
  switch: ToggleRight,
  weather: CloudSun,
  safetyMonitor: ShieldCheck,
};

const GUIDING_POLL_MS = 3_000;

type Actions = ReturnType<typeof useEquipmentActions>;
type Device = ObservatoryStatus["devices"][number];
type RowProps = {
  readonly device: Device;
  readonly status: ObservatoryStatus;
  readonly actions: Actions;
  readonly online: boolean;
  readonly open: boolean;
  readonly onToggle: () => void;
  readonly connection: React.ReactNode;
};

const CONNECTED: Reading = { dot: "idle", text: "Connected" };

/** Waits `ms` after the last call before running; lets − / + taps add up into one move. */
function useDebounced(ms: number) {
  const timer = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  React.useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current);
  }, []);
  return React.useCallback(
    (run: () => void) => {
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(run, ms);
    },
    [ms],
  );
}

/** One labelled control inside an expanded row. */
function Field({ label, hint, children }: { readonly label: string; readonly hint?: string; readonly children: React.ReactNode }) {
  return (
    <View className="min-h-8 flex-row items-center gap-3">
      <View className="min-w-0 flex-1">
        <Text className="text-[13px]">{label}</Text>
        {hint ? <Text className="text-[11px] text-muted-foreground">{hint}</Text> : null}
      </View>
      {children}
    </View>
  );
}

/** True while a sequence runs and nobody has unlocked the card. */
const EquipmentLocked = React.createContext(false);

/** Relocks this long after the last touch on an unlocked card, while a sequence is running. */
const RELOCK_IDLE_MS = 2 * 60_000;

/** Controls that the lock turns off: dimmed and deaf to taps, but still visible. */
function Guarded({ locked, className, children }: { readonly locked: boolean; readonly className?: string; readonly children: React.ReactNode }) {
  return (
    <View
      pointerEvents={locked ? "none" : "auto"}
      accessibilityElementsHidden={locked}
      importantForAccessibility={locked ? "no-hide-descendants" : "auto"}
      className={cn(className, locked && "opacity-40")}
    >
      {children}
    </View>
  );
}

/** The shared row: icon, name, status line, one action, connection switch. Always 60px tall. */
function DeviceRowFrame({
  device,
  actions,
  reading,
  light,
  lightPct,
  action,
  expandable,
  open,
  onToggle,
  connection,
  below,
  children,
}: Omit<RowProps, "status" | "online"> & {
  readonly reading: Reading;
  readonly light?: LightWarning | undefined;
  readonly lightPct?: number | undefined;
  readonly action: RowActionState | null;
  readonly expandable: boolean;
  readonly below?: React.ReactNode;
  readonly children?: React.ReactNode;
}) {
  const kind = device.kind;
  const errorSlot = Object.keys(actions.errors).find(
    (slot) => slot === kind || slot.startsWith(`${kind}:`) || slot === `conn:${kind}`,
  );
  const error = errorSlot ? actions.errors[errorSlot] : undefined;
  const shown: RowActionState | null =
    errorSlot && actions.canRetry(errorSlot) ? { kind: "retry", onPress: () => actions.retry(errorSlot) } : action;
  const locked = React.useContext(EquipmentLocked);
  const Icon = ICON[kind];
  const tint = iconTint(light);
  const isOpen = expandable && open;

  return (
    <View className={cn("border-b border-border", isOpen && "bg-muted/30")}>
      <View className="h-[60px] flex-row items-center gap-3 px-4">
        <Pressable
          disabled={!expandable}
          accessibilityRole={expandable ? "button" : undefined}
          accessibilityState={expandable ? { expanded: isOpen } : undefined}
          onPress={onToggle}
          className={cn("min-w-0 flex-1 flex-row items-center gap-3 self-stretch", expandable && "web:hover:bg-muted/30")}
        >
          <View className={cn("size-8 items-center justify-center rounded-lg", tint.box)}>
            <Icon size={15} color={tint.color} />
          </View>
          <View className="min-w-0 flex-1">
            <View className="min-w-0 flex-row items-baseline gap-2">
              <Text numberOfLines={1} className="shrink-0 text-sm font-medium">{DEVICE_LABEL[kind]}</Text>
              {device.name ? (
                <Text numberOfLines={1} className="shrink text-[11px] text-muted-foreground/70">
                  {device.name}
                </Text>
              ) : null}
            </View>
            <StatusLine dot={reading.dot} text={reading.text} error={error} light={light} lightPct={lightPct} />
          </View>
        </Pressable>
        <Guarded locked={locked} className="flex-row items-center gap-3">
          <RowAction state={shown} />
          {connection}
        </Guarded>
      </View>
      {below ? <Guarded locked={locked}>{below}</Guarded> : null}
      {isOpen ? (
        <Guarded locked={locked} className="gap-3 pb-4 pl-[60px] pr-4">
          {children}
        </Guarded>
      ) : null}
    </View>
  );
}

/** What a row says while its connection is changing or off. */
function connectionReading(device: Device, actions: Actions): Reading | undefined {
  const pending = actions.pending[`conn:${device.kind}`];
  if (pending) return { dot: "busy", text: pending.meta ? "Connecting" : "Disconnecting" };
  if (!device.connected) return { dot: "idle", text: "Disconnected" };
  return undefined;
}

function busyState(actions: Actions, slot: string, status: ObservatoryStatus): RowActionState | null {
  const pending = actions.pending[slot];
  if (pending) {
    return {
      kind: "busy",
      label: pending.label,
      progress: pending.progress?.(status),
      onStop: pending.stop ? () => actions.stop(slot) : undefined,
    };
  }
  return actions.done[slot] ? { kind: "done" } : null;
}

// ---------------------------------------------------------------------------------------------
// Mount: Park / Unpark on the row; the move pad, tracking and Go home inside.

const MOUNT_STOP: ObservatoryEquipmentCommand = { target: "mount", action: "stop" };

const PAD_CELL = "size-11 items-center justify-center rounded-[10px] border border-foreground/15 web:select-none web:touch-none";

/** Hold-to-move, like a hand controller. The middle button stops whatever the mount is doing. */
function MovePad({
  held,
  disabled,
  onPress,
  onRelease,
  onStop,
}: {
  readonly held: MountMoveDirection | null;
  readonly disabled: boolean;
  readonly onPress: (direction: MountMoveDirection) => void;
  readonly onRelease: () => void;
  readonly onStop: (() => void) | undefined;
}) {
  const cell = (direction: MountMoveDirection, label: string) => {
    const on = held === direction;
    return (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Move ${direction}`}
        accessibilityHint="Hold to move, let go to stop"
        accessibilityState={{ disabled, selected: on }}
        disabled={disabled}
        onPressIn={() => onPress(direction)}
        onPressOut={onRelease}
        className={cn(PAD_CELL, on ? "border-transparent bg-foreground" : "web:hover:bg-accent", disabled && "opacity-30")}
      >
        <Text className={cn("text-[13px] font-semibold", on && "text-background")}>{label}</Text>
      </Pressable>
    );
  };
  const blank = <View className="size-11" />;
  return (
    <View className="shrink-0 gap-1.5">
      <View className="flex-row gap-1.5">
        {blank}
        {cell("north", "N")}
        {blank}
      </View>
      <View className="flex-row gap-1.5">
        {cell("west", "W")}
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Stop the mount"
          disabled={!onStop}
          onPress={onStop}
          className={cn(PAD_CELL, onStop ? "web:hover:bg-accent" : "opacity-30")}
        >
          <Square size={12} color="#f87171" fill="#f87171" />
        </Pressable>
        {cell("east", "E")}
      </View>
      <View className="flex-row gap-1.5">
        {blank}
        {cell("south", "S")}
        {blank}
      </View>
    </View>
  );
}

function MountRow(props: RowProps) {
  const { device, status, actions, online, open } = props;
  const m = status.mount;
  const pending = actions.pending.mount;
  const tracking = actions.pending["mount:tracking"];
  const ready = device.connected && online;
  const { report } = actions;
  const move = useMountMove(React.useCallback((text: string) => report("mount:move", text), [report]));
  const { release } = move;

  // The pad lives in the expanded area: closing it, losing the mount, or the card locking lets go.
  const locked = React.useContext(EquipmentLocked);
  React.useEffect(() => {
    if (!open || !ready || locked) release();
  }, [open, ready, locked, release]);

  const park = () =>
    void actions.send("mount", { target: "mount", action: "park" }, {
      label: "Parking",
      until: (s) => s.mount?.parked === true,
      stop: MOUNT_STOP,
      timeoutMs: 5 * 60_000,
      timeoutText: "The mount didn't report parked within 5 minutes",
    });
  const unpark = () =>
    void actions.send("mount", { target: "mount", action: "unpark" }, {
      label: "Unparking",
      until: (s) => s.mount?.parked === false,
      timeoutMs: 2 * 60_000,
      timeoutText: "The mount didn't report unparked within 2 minutes",
    });
  const home = () => {
    const startedAt = Date.now();
    void actions.send("mount", { target: "mount", action: "home" }, {
      label: "Homing",
      // Drivers that don't report AtHome: done once the slew has started and stopped.
      until: (s) => s.mount?.atHome === true || (s.mount?.atHome === undefined && !s.mount?.slewing && Date.now() - startedAt > 5_000),
      stop: MOUNT_STOP,
      timeoutMs: 5 * 60_000,
      timeoutText: "The mount didn't reach home within 5 minutes",
    });
  };

  const moving = move.held !== null;
  const stopMount = moving
    ? release
    : pending?.stop
      ? () => actions.stop("mount")
      : m?.slewing
        ? () => void actions.fire("mount", MOUNT_STOP)
        : undefined;

  let action: RowActionState | null = null;
  if (ready && m) {
    action = moving
      ? { kind: "busy", label: "Moving", onStop: release }
      : (busyState(actions, "mount", status) ??
        (m.parked
          ? { kind: "idle", label: "Unpark", onPress: unpark }
          : m.slewing
            ? { kind: "busy", label: "Slewing", onStop: () => void actions.fire("mount", MOUNT_STOP) }
            : { kind: "idle", label: "Park", onPress: park }));
  }

  return (
    <DeviceRowFrame
      {...props}
      reading={connectionReading(device, actions) ?? mountReading(status, moving ? `Moving ${move.held}` : pending?.label) ?? CONNECTED}
      action={action}
      expandable={ready && Boolean(m)}
    >
      {m ? (
        <View className="flex-row items-center gap-5">
          <MovePad
            held={move.held}
            // A goto in progress (slewing without our hold) locks the pad; a hand move shows as slewing too.
            disabled={!ready || m.parked || Boolean(pending) || (m.slewing && !moving)}
            onPress={move.press}
            onRelease={release}
            onStop={stopMount}
          />
          <View className="min-w-0 flex-1 gap-2.5">
            <Field label="Tracking">
              <Switch
                accessibilityLabel="Tracking"
                checked={tracking ? Boolean(tracking.meta) : m.tracking}
                pending={Boolean(tracking)}
                disabled={m.parked || Boolean(pending)}
                onCheckedChange={(next) =>
                  void actions.send("mount:tracking", { target: "mount", action: next ? "trackingOn" : "trackingOff" }, {
                    label: "Tracking",
                    meta: next,
                    until: (s) => s.mount?.tracking === next,
                    timeoutMs: 20_000,
                    timeoutText: `Tracking didn't turn ${next ? "on" : "off"}`,
                  })
                }
              />
            </Field>
            <View className="flex-row">
              <SmallButton label="Go home" disabled={m.parked || m.atHome === true || Boolean(pending) || moving} onPress={home} />
            </View>
            <Text className="text-[11px] leading-4 text-muted-foreground">
              {m.parked ? "Unpark to move, track or home." : "Hold a direction to move. Let go to stop."}
            </Text>
          </View>
        </View>
      ) : null}
    </DeviceRowFrame>
  );
}

// ---------------------------------------------------------------------------------------------
// Camera: Cool to / Warm up on the row; the target and Cooler off inside.

function CameraRow(props: RowProps) {
  const { device, status, actions, online } = props;
  const c = status.camera;
  const pending = actions.pending.camera;
  const ready = device.connected && online && Boolean(c);
  const canCool = c?.canSetTemperature !== false;
  const [target, setTarget] = React.useState(() => Math.round(c?.targetTemperatureC ?? -10));
  const debounce = useDebounced(800);

  // Follow the camera's own target unless the user is changing it here.
  const reported = c?.targetTemperatureC;
  React.useEffect(() => {
    if (reported !== undefined && !pending) setTarget(Math.round(reported));
  }, [reported, pending]);

  const coolTo = (t: number) => {
    const from = status.camera?.temperatureC;
    void actions.send("camera", { target: "camera", action: "cool", temperatureC: t }, {
      label: `Cooling to ${formatTemp(t, 0)}`,
      meta: t,
      until: (s) =>
        s.camera?.coolerOn === true &&
        s.camera.temperatureC !== undefined &&
        Math.abs(s.camera.temperatureC - t) <= AT_TARGET_C,
      progress:
        from === undefined || Math.abs(from - t) < AT_TARGET_C
          ? undefined
          : (s) => (s.camera?.temperatureC === undefined ? undefined : (from - s.camera.temperatureC) / (from - t)),
      timeoutMs: 45 * 60_000,
      timeoutText: `The camera didn't reach ${formatTemp(t, 0)} within 45 minutes`,
    });
  };
  const warm = () =>
    void actions.send("camera", { target: "camera", action: "warm" }, {
      label: "Warming up",
      until: (s) => s.camera?.coolerOn === false,
      timeoutMs: 45 * 60_000,
      timeoutText: "The camera didn't finish warming within 45 minutes",
    });
  const coolerOff = () =>
    void actions.send("camera", { target: "camera", action: "coolerOff" }, {
      label: "Turning cooler off",
      until: (s) => s.camera?.coolerOn === false,
      timeoutMs: 60_000,
      timeoutText: "The cooler didn't turn off",
    });

  const changeTarget = (next: number) => {
    const t = Math.max(-50, Math.min(30, Math.round(next)));
    setTarget(t);
    if (c?.coolerOn) debounce(() => coolTo(t));
  };

  let action: RowActionState | null = null;
  if (ready && canCool) {
    action =
      busyState(actions, "camera", status) ??
      (c?.coolerOn
        ? { kind: "idle", label: "Warm up", onPress: warm }
        : { kind: "idle", label: `Cool to ${formatTemp(target, 0)}`, onPress: () => coolTo(target) });
  }

  return (
    <DeviceRowFrame
      {...props}
      reading={connectionReading(device, actions) ?? cameraReading(status) ?? CONNECTED}
      action={action}
      expandable={ready}
    >
      {canCool ? (
        <>
          <Field label="Cooling target" hint={c?.coolerOn ? "Changes apply straight away" : "Used by “Cool to”"}>
            <Stepper
              accessibilityLabel="cooling target in degrees Celsius"
              value={`${target < 0 ? "−" : ""}${Math.abs(target)}°C`}
              pending={Boolean(c?.coolerOn && target !== Math.round(c.targetTemperatureC ?? target))}
              onStep={(direction) => changeTarget(target + direction)}
              onSubmit={(text) => {
                const n = parseNumber(text.replace(/c$/i, ""));
                if (n !== undefined) changeTarget(n);
              }}
            />
          </Field>
          {c?.coolerOn ? (
            <Field label="Cooler" hint="Off now, without warming up first">
              <SmallButton label="Turn off" disabled={Boolean(pending)} onPress={coolerOff} />
            </Field>
          ) : null}
        </>
      ) : (
        <Text className="text-xs text-muted-foreground">This camera has no cooler.</Text>
      )}
    </DeviceRowFrame>
  );
}

// ---------------------------------------------------------------------------------------------
// Filter wheel: every filter as a chip, always visible. They are its only control.

function FilterWheelRow(props: RowProps) {
  const { device, status, actions, online } = props;
  const pending = actions.pending.filterWheel;
  const target = typeof pending?.meta === "string" ? pending.meta : undefined;
  const filters = status.filters ?? [];
  const ready = device.connected && online;

  const select = (filter: string) =>
    void actions.send("filterWheel", { target: "filterWheel", action: "select", filter }, {
      label: `Moving to ${filter}`,
      meta: filter,
      until: (s) => s.currentFilter === filter && s.filterMoving !== true,
      timeoutMs: 60_000,
      timeoutText: `The filter wheel didn't reach ${filter}`,
    });

  return (
    <DeviceRowFrame
      {...props}
      reading={connectionReading(device, actions) ?? filterReading(status, target) ?? CONNECTED}
      action={null}
      expandable={false}
      below={
        ready && filters.length > 0 ? (
          <View className="-mt-1 flex-row flex-wrap gap-1.5 pb-3.5 pl-[60px] pr-4" accessibilityRole="radiogroup">
            {filters.map((filter) => {
              const isTarget = filter === target;
              const isCurrent = !target && filter === status.currentFilter;
              return (
                <Pressable
                  key={filter}
                  accessibilityRole="radio"
                  accessibilityState={{ checked: isCurrent, busy: isTarget }}
                  disabled={Boolean(pending) || isCurrent}
                  onPress={() => select(filter)}
                  className={cn(
                    "h-[30px] min-w-11 items-center justify-center rounded-lg border px-2.5",
                    isCurrent
                      ? "border-transparent bg-foreground"
                      : isTarget
                        ? "border-amber-500/60"
                        : "border-foreground/15 web:hover:bg-accent",
                  )}
                >
                  <Text
                    className={cn(
                      "text-xs font-medium",
                      isCurrent ? "text-background" : isTarget ? "text-amber-500" : "text-muted-foreground",
                    )}
                  >
                    {filter}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        ) : null
      }
    />
  );
}

// ---------------------------------------------------------------------------------------------
// Focuser: Autofocus on the row; fine / coarse steps and a typed position inside.

function FocuserRow(props: RowProps) {
  const { device, status, actions, online } = props;
  const f = status.focuser;
  const pending = actions.pending.focuser;
  const autofocusing = pending?.meta === "autofocus";
  const moveTarget = typeof pending?.meta === "number" ? pending.meta : undefined;
  const steps = f?.stepSizes ?? { fine: 10, coarse: 100 };
  const [size, setSize] = React.useState<"fine" | "coarse">("fine");
  const [draft, setDraft] = React.useState<number | null>(null);
  const draftRef = React.useRef<number | null>(null);
  const debounce = useDebounced(600);
  const ready = device.connected && online && Boolean(f);

  // NINA doesn't report an autofocus run, so call it done once the focuser has moved and then
  // stayed still for a while.
  const af = React.useRef({ sawMoving: false, lastMovingAt: 0 });
  React.useEffect(() => {
    if (autofocusing && f?.moving) af.current = { sawMoving: true, lastMovingAt: Date.now() };
  }, [autofocusing, f?.moving, f?.position]);

  const move = (position: number) => {
    const p = Math.max(0, Math.round(position));
    draftRef.current = null;
    setDraft(null);
    void actions.send("focuser", { target: "focuser", action: "move", position: p }, {
      label: "Moving",
      meta: p,
      until: (s) => s.focuser?.position === p && !s.focuser.moving,
      stop: { target: "focuser", action: "stop" },
      timeoutMs: 2 * 60_000,
      timeoutText: `The focuser didn't reach ${p.toLocaleString("en-US")}`,
    });
  };
  const autofocus = () => {
    af.current = { sawMoving: false, lastMovingAt: 0 };
    void actions.send("focuser", { target: "focuser", action: "autofocus" }, {
      label: "Autofocusing",
      meta: "autofocus",
      until: (s) => af.current.sawMoving && !s.focuser?.moving && Date.now() - af.current.lastMovingAt > 10_000,
      stop: { target: "focuser", action: "cancelAutofocus" },
      timeoutMs: 20 * 60_000,
      timeoutText: "Autofocus didn't finish within 20 minutes",
    });
  };
  const nudge = (direction: -1 | 1) => {
    if (!f) return;
    const next = Math.max(0, (draftRef.current ?? moveTarget ?? f.position) + direction * steps[size]);
    draftRef.current = next;
    setDraft(next);
    debounce(() => {
      if (draftRef.current !== null) move(draftRef.current);
    });
  };

  let action: RowActionState | null = null;
  if (ready && status.capabilities?.sequencing !== false) {
    action = busyState(actions, "focuser", status) ?? { kind: "idle", label: "Autofocus", onPress: autofocus };
  }

  const shownPosition = draft ?? moveTarget ?? f?.position ?? 0;
  return (
    <DeviceRowFrame
      {...props}
      reading={connectionReading(device, actions) ?? focuserReading(status, draft ?? moveTarget, autofocusing) ?? CONNECTED}
      action={action}
      expandable={ready}
    >
      <Field label="Step">
        <Segmented
          value={size}
          onChange={setSize}
          options={[
            { value: "fine", label: `Fine ${steps.fine}` },
            { value: "coarse", label: `Coarse ${steps.coarse}` },
          ]}
        />
      </Field>
      <Field label="Position" hint={autofocusing ? "Locked during autofocus" : "Tap the number to type one"}>
        <Stepper
          accessibilityLabel="focuser position"
          width="w-24"
          value={shownPosition.toLocaleString("en-US")}
          pending={draft !== null || moveTarget !== undefined}
          disabled={autofocusing}
          onStep={nudge}
          onSubmit={(text) => {
            const n = parseNumber(text);
            if (n !== undefined && n !== f?.position) move(n);
          }}
        />
      </Field>
    </DeviceRowFrame>
  );
}

// ---------------------------------------------------------------------------------------------
// Guider: Start / Stop guiding on the row; Calibrate inside.

const GUIDER_STOP: ObservatoryEquipmentCommand = { target: "guider", action: "stop" };

function GuiderRow(props: RowProps & { readonly guiding: { readonly state?: string; readonly rms?: number } | null }) {
  const { device, status, actions, online, guiding } = props;
  const pending = actions.pending.guider;
  const phase = guiderPhase(guiding?.state);
  const phaseRef = React.useRef(phase);
  phaseRef.current = phase;
  const ready = device.connected && online;

  const start = (calibrate: boolean) =>
    void actions.send("guider", { target: "guider", action: "start", calibrate }, {
      label: calibrate ? "Calibrating" : "Starting",
      until: () => phaseRef.current === "guiding",
      stop: GUIDER_STOP,
      timeoutMs: (calibrate ? 10 : 3) * 60_000,
      timeoutText: calibrate ? "Calibration didn't finish within 10 minutes" : "Guiding didn't start within 3 minutes",
    });
  const stopGuiding = () =>
    void actions.send("guider", GUIDER_STOP, {
      label: "Stopping",
      until: () => phaseRef.current !== "guiding" && phaseRef.current !== "lost",
      timeoutMs: 30_000,
      timeoutText: "Guiding didn't stop",
    });

  let action: RowActionState | null = null;
  if (ready) {
    action =
      busyState(actions, "guider", status) ??
      (phase === "guiding" || phase === "lost"
        ? { kind: "idle", label: "Stop guiding", onPress: stopGuiding }
        : phase === "calibrating"
          ? { kind: "busy", label: "Calibrating", onStop: () => void actions.fire("guider", GUIDER_STOP) }
          : { kind: "idle", label: "Start guiding", onPress: () => start(false) });
  }

  const reading: Reading = pending
    ? { dot: "busy", text: pending.label }
    : status.capabilities?.guiding && guiding
      ? guiderReading(guiding.state, guiding.rms)
      : CONNECTED;

  return (
    <DeviceRowFrame
      {...props}
      reading={connectionReading(device, actions) ?? reading}
      action={action}
      expandable={ready}
    >
      <Field label="Calibration" hint="Calibrates fresh, then guides">
        <SmallButton
          label={phase === "guiding" ? "Recalibrate" : "Calibrate"}
          disabled={Boolean(pending) || phase === "calibrating"}
          onPress={() => start(true)}
        />
      </Field>
    </DeviceRowFrame>
  );
}

// ---------------------------------------------------------------------------------------------
// Flat panel: the cover is the row button and nothing else. The light lives inside.

function FlatPanelRow(props: RowProps) {
  const { device, status, actions, online } = props;
  const p = status.flatPanel;
  const pending = actions.pending.flatPanel;
  const light = actions.pending["flatPanel:light"];
  const r = flatPanelReading(status);
  const ready = device.connected && online && Boolean(p);
  const range = p ? p.maxBrightness - p.minBrightness : 0;
  const toPct = (value: number) => (p && range > 0 ? Math.round(((value - p.minBrightness) / range) * 100) : 0);
  const [pct, setPct] = React.useState<number | null>(null);
  const debounce = useDebounced(500);

  const cover = (open: boolean) =>
    void actions.send("flatPanel", { target: "flatPanel", action: open ? "openCover" : "closeCover" }, {
      label: open ? "Opening flat panel" : "Closing flat panel",
      meta: open,
      until: (s) => s.flatPanel?.coverState === (open ? "open" : "closed"),
      timeoutMs: 90_000,
      timeoutText: `The cover didn't report ${open ? "open" : "closed"} within 90 seconds`,
    });
  const setBrightness = (nextPct: number) => {
    if (!p) return;
    const clamped = Math.max(0, Math.min(100, Math.round(nextPct)));
    setPct(clamped);
    debounce(() => {
      const brightness = Math.round(p.minBrightness + (clamped / 100) * range);
      void actions.send("flatPanel:brightness", { target: "flatPanel", action: "setBrightness", brightness }, {
        label: "Brightness",
      });
      setPct(null);
    });
  };

  let action: RowActionState | null = null;
  if (ready && p?.supportsOpenClose) {
    action =
      busyState(actions, "flatPanel", status) ??
      (p.coverState === "moving"
        ? { kind: "busy", label: "Cover moving" }
        : p.coverState === "closed"
          ? { kind: "idle", label: "Open flat panel", onPress: () => cover(true) }
          : { kind: "idle", label: "Close flat panel", onPress: () => cover(false) });
  }

  const base = connectionReading(device, actions);
  const reading: Reading =
    base ?? (pending ? { dot: "busy", text: pending.meta ? "Cover opening" : "Cover closing" } : (r ?? CONNECTED));

  return (
    <DeviceRowFrame
      {...props}
      reading={reading}
      light={base ? undefined : r?.light}
      lightPct={r?.lightPct}
      action={action}
      expandable={ready && Boolean(p?.supportsOnOff)}
    >
      {p ? (
        <Field label="Light">
          <Stepper
            accessibilityLabel="light brightness in percent"
            value={`${pct ?? toPct(p.brightness)}%`}
            pending={pct !== null}
            onStep={(direction) => setBrightness((pct ?? toPct(p.brightness)) + direction * 5)}
            onSubmit={(text) => {
              const n = parseNumber(text.replace("%", ""));
              if (n !== undefined) setBrightness(n);
            }}
          />
          <Switch
            accessibilityLabel="Flat panel light"
            checked={light ? Boolean(light.meta) : p.lightOn}
            pending={Boolean(light)}
            onCheckedChange={(next) =>
              void actions.send("flatPanel:light", { target: "flatPanel", action: next ? "lightOn" : "lightOff" }, {
                label: "Light",
                meta: next,
                until: (s) => s.flatPanel?.lightOn === next,
                timeoutMs: 15_000,
                timeoutText: `The light didn't turn ${next ? "on" : "off"}`,
              })
            }
          />
        </Field>
      ) : null}
    </DeviceRowFrame>
  );
}

// ---------------------------------------------------------------------------------------------
// Rotator: a simple "Rotate to", in mechanical degrees (a sky angle needs a plate solve).

function RotatorRow(props: RowProps) {
  const { device, status, actions, online } = props;
  const rot = status.rotator;
  const pending = actions.pending.rotator;
  const target = typeof pending?.meta === "number" ? pending.meta : undefined;
  const [text, setText] = React.useState<string | null>(null);
  const ready = device.connected && online && Boolean(rot);

  const rotate = () => {
    const n = parseNumber(text ?? "");
    if (n === undefined) return;
    const deg = Math.round((((n % 360) + 360) % 360) * 10) / 10;
    setText(null);
    void actions.send("rotator", { target: "rotator", action: "move", mechanicalDeg: deg }, {
      label: "Rotating",
      meta: deg,
      until: (s) => s.rotator !== undefined && !s.rotator.moving && Math.abs(s.rotator.mechanicalPositionDeg - deg) < 0.5,
      stop: { target: "rotator", action: "stop" },
      timeoutMs: 2 * 60_000,
      timeoutText: `The rotator didn't reach ${deg}°`,
    });
  };

  return (
    <DeviceRowFrame
      {...props}
      reading={connectionReading(device, actions) ?? rotatorReading(status, target) ?? CONNECTED}
      action={ready ? busyState(actions, "rotator", status) : null}
      expandable={ready}
    >
      {rot ? (
        <Field label="Rotate to" hint="Mechanical angle">
          <View className="h-8 flex-row items-center overflow-hidden rounded-lg border border-foreground/15">
            <TextInput
              accessibilityLabel="Rotator angle in degrees"
              value={text ?? (target ?? rot.mechanicalPositionDeg).toFixed(1)}
              onChangeText={setText}
              onSubmitEditing={rotate}
              selectTextOnFocus
              keyboardType="numbers-and-punctuation"
              returnKeyType="go"
              className="w-20 text-center text-[13px] font-medium text-foreground web:outline-none"
            />
            <Text className="pr-2.5 text-xs text-muted-foreground">°</Text>
          </View>
          {pending ? (
            <SmallButton label="Stop" destructive onPress={() => actions.stop("rotator")} />
          ) : (
            <SmallButton label="Rotate" disabled={text === null} onPress={rotate} />
          )}
        </Field>
      ) : null}
    </DeviceRowFrame>
  );
}

// ---------------------------------------------------------------------------------------------
// Dome: no shutter state yet, so plain commands inside.

function DomeRow(props: RowProps) {
  const { device, actions, online } = props;
  const pending = actions.pending.dome;
  const ready = device.connected && online;
  const run = (action: "open" | "close" | "park" | "stop", label: string) =>
    void actions.send("dome", { target: "dome", action }, { label });
  return (
    <DeviceRowFrame
      {...props}
      reading={connectionReading(device, actions) ?? (pending ? { dot: "busy", text: pending.label } : CONNECTED)}
      action={null}
      expandable={ready}
    >
      <View className="flex-row flex-wrap gap-2">
        <SmallButton label="Open" disabled={Boolean(pending)} onPress={() => run("open", "Opening")} />
        <SmallButton label="Close" disabled={Boolean(pending)} onPress={() => run("close", "Closing")} />
        <SmallButton label="Park" disabled={Boolean(pending)} onPress={() => run("park", "Parking")} />
        <SmallButton label="Stop" destructive onPress={() => run("stop", "Stopping")} />
      </View>
    </DeviceRowFrame>
  );
}

function PlainRow(props: RowProps) {
  const { device, status, actions } = props;
  const text = deviceReading(device.kind, status);
  return (
    <DeviceRowFrame
      {...props}
      reading={connectionReading(device, actions) ?? (text ? { dot: device.kind === "safetyMonitor" && status.safe !== undefined ? (status.safe ? "ok" : "bad") : "idle", text } : CONNECTED)}
      action={null}
      expandable={false}
    />
  );
}

// ---------------------------------------------------------------------------------------------

/** PHD2's state through NINA, polled only while a guider is connected. */
function useGuiding(enabled: boolean) {
  const { client, activeRigId } = useNode();
  const [guiding, setGuiding] = React.useState<{ state?: string; rms?: number } | null>(null);
  React.useEffect(() => {
    if (!enabled || !client) {
      setGuiding(null);
      return;
    }
    const abort = new AbortController();
    const read = () =>
      void client
        .guiding(activeRigId, abort.signal)
        .then((res) => {
          if (abort.signal.aborted) return;
          const g = res.guiding;
          setGuiding(g ? { ...(g.state ? { state: g.state } : {}), rms: g.rmsArcsec.total } : null);
        })
        .catch(() => undefined);
    read();
    const timer = setInterval(read, GUIDING_POLL_MS);
    return () => {
      abort.abort();
      clearInterval(timer);
    };
  }, [client, activeRigId, enabled]);
  return guiding;
}

export function EquipmentCard({
  status,
  onSetUp,
}: {
  readonly status: ObservatoryStatus;
  readonly onSetUp: () => void;
}) {
  const actions = useEquipmentActions(status);
  const [open, setOpen] = React.useState<ObservatoryDeviceKind | null>(null);
  const [showOtherDevices, setShowOtherDevices] = React.useState(false);
  const { present, missing } = splitDevices(status);
  const online = status.control.state === "online";
  // Protected mode: while a sequence runs, the controls are locked against stray taps. Holding
  // the header button unlocks them for emergencies; they relock after two idle minutes, and
  // every new run starts locked.
  const running = status.sequence?.running === true;
  const [unlocked, setUnlocked] = React.useState(false);
  const lastTouch = React.useRef(0);
  React.useEffect(() => {
    if (!running) setUnlocked(false);
  }, [running]);
  React.useEffect(() => {
    if (!running || !unlocked) return;
    const tick = setInterval(() => {
      if (Date.now() - lastTouch.current > RELOCK_IDLE_MS) setUnlocked(false);
    }, 5_000);
    return () => clearInterval(tick);
  }, [running, unlocked]);
  const locked = running && !unlocked;
  const nina = online && (status.provider === "nina" || status.control.driver.toLowerCase() === "nina");
  // Older nodes and profiles that are temporarily unreadable omit configuration metadata.
  const unverified = nina
    ? status.devices.filter((device) => device.configured === undefined && !device.connected && !device.name.trim())
    : [];
  const rows = [...present, ...unverified.filter((device) => device.kind === "mount" || showOtherDevices)];
  const guiderConnected = status.devices.some((device) => device.kind === "guider" && device.connected);
  const guiding = useGuiding(online && guiderConnected && status.capabilities?.guiding === true);

  const setConnected = (device: Device, next: boolean) =>
    void actions.send(`conn:${device.kind}`, { target: "device", kind: device.kind, action: next ? "connect" : "disconnect" }, {
      label: next ? "Connecting" : "Disconnecting",
      meta: next,
      until: (s) => s.devices.find((d) => d.kind === device.kind)?.connected === next,
      timeoutMs: 60_000,
      timeoutText: `${DEVICE_LABEL[device.kind]} didn't ${next ? "connect" : "disconnect"} within a minute`,
    });

  const connecting = Object.keys(actions.pending).some((slot) => slot.startsWith("conn:"));
  const connected = present.filter((device) => device.connected);
  const disconnected = [...present.filter((device) => !device.connected), ...unverified];
  const allConnected = connected.length > 0 && disconnected.length === 0;

  return (
    <View
      className="overflow-hidden rounded-2xl border border-border bg-card"
      // Any touch on an unlocked card counts as activity and holds off the relock.
      onStartShouldSetResponderCapture={() => {
        lastTouch.current = Date.now();
        return false;
      }}
    >
      <View className="h-[54px] flex-row items-center gap-2 border-b border-border px-4">
        <Text className="text-sm font-semibold">Equipment</Text>
        <Text numberOfLines={1} className={cn("flex-1 text-xs", running && unlocked ? "text-amber-500" : "text-muted-foreground")}>
          {locked
            ? "Locked while imaging"
            : running
              ? "Unlocked · relocks when idle"
              : present.length > 0
                ? `${connected.length} of ${present.length} connected`
                : ""}
        </Text>
        {running ? (
          <LockButton
            locked={locked}
            onUnlock={() => {
              lastTouch.current = Date.now();
              setUnlocked(true);
            }}
            onLock={() => setUnlocked(false)}
          />
        ) : online ? (
          <Button
            variant="ghost"
            size="sm"
            className="w-32"
            disabled={connecting || (!allConnected && disconnected.length === 0)}
            onPress={() => (allConnected ? connected : disconnected).forEach((device) => setConnected(device, !allConnected))}
          >
            <Text numberOfLines={1}>{connecting ? "Working…" : allConnected ? "Disconnect all" : "Connect all"}</Text>
          </Button>
        ) : null}
      </View>

      <EquipmentLocked.Provider value={locked}>
      {rows.map((device) => {
        const conn = actions.pending[`conn:${device.kind}`];
        const props: RowProps = {
          device,
          status,
          actions,
          online,
          open: open === device.kind,
          onToggle: () => setOpen(open === device.kind ? null : device.kind),
          connection: (
            <Switch
              accessibilityLabel={`${DEVICE_LABEL[device.kind]} connected`}
              checked={conn ? Boolean(conn.meta) : device.connected}
              pending={Boolean(conn)}
              disabled={!online || Boolean(conn)}
              onCheckedChange={(next) => setConnected(device, next)}
            />
          ),
        };
        switch (device.kind) {
          case "mount":
            return <MountRow key={device.kind} {...props} />;
          case "camera":
            return <CameraRow key={device.kind} {...props} />;
          case "filterWheel":
            return <FilterWheelRow key={device.kind} {...props} />;
          case "focuser":
            return <FocuserRow key={device.kind} {...props} />;
          case "guider":
            return <GuiderRow key={device.kind} {...props} guiding={guiding} />;
          case "flatPanel":
            return <FlatPanelRow key={device.kind} {...props} />;
          case "rotator":
            return <RotatorRow key={device.kind} {...props} />;
          case "dome":
            return <DomeRow key={device.kind} {...props} />;
          default:
            return <PlainRow key={device.kind} {...props} />;
        }
      })}
      </EquipmentLocked.Provider>

      {unverified.some((device) => device.kind !== "mount") ? (
        <Button
          variant="ghost"
          size="sm"
          className="ml-2 self-start"
          accessibilityState={{ expanded: showOtherDevices }}
          onPress={() => setShowOtherDevices(!showOtherDevices)}
        >
          <Text>{showOtherDevices ? "Hide other NINA devices" : "Show other NINA devices"}</Text>
        </Button>
      ) : null}

      <View className="flex-row items-center justify-between gap-2 px-4 py-3">
        <Text className="flex-1 text-xs text-muted-foreground">
          {unverified.length > 0
            ? "Connect all also tries devices whose setup NINA hasn’t reported."
            : missing.length > 0
              ? `${missing.map((kind, i) => (i === 0 ? DEVICE_LABEL[kind] : DEVICE_LABEL[kind].toLowerCase())).join(", ")} not set up`
              : online
                ? "Tap a device for its controls"
                : status.control.state === "offline"
                  ? status.control.detail
                  : ""}
        </Text>
        <Button variant="ghost" size="sm" onPress={onSetUp}>
          <Text>Set up</Text>
        </Button>
      </View>
    </View>
  );
}
