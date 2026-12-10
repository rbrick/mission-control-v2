import type {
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
  Telescope,
  ToggleRight,
  Warehouse,
  type LucideIcon,
} from "lucide-react-native";
import * as React from "react";
import { Pressable, View } from "react-native";

import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { Switch } from "../../components/ui/switch";
import { Text } from "../../components/ui/text";
import { DEVICE_LABEL, deviceReading, splitDevices } from "../../lib/rigStatus";
import { cn } from "../../lib/utils";
import { useNode } from "../../state/nodeContext";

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

type Run = (command: ObservatoryEquipmentCommand, done: string) => void;

function Act({
  label,
  onPress,
  disabled,
  selected,
}: {
  readonly label: string;
  readonly onPress: () => void;
  readonly disabled?: boolean | undefined;
  readonly selected?: boolean;
}) {
  return (
    <Button variant={selected ? "default" : "outline"} size="sm" disabled={disabled} onPress={onPress}>
      <Text>{label}</Text>
    </Button>
  );
}

function NumberAction({
  initial,
  label,
  disabled,
  onSubmit,
}: {
  readonly initial: string;
  readonly label: string;
  readonly disabled: boolean;
  readonly onSubmit: (value: number) => void;
}) {
  const [value, setValue] = React.useState(initial);
  const parsed = Number(value);
  return (
    <View className="flex-row items-center gap-1.5">
      <Input
        value={value}
        onChangeText={setValue}
        keyboardType="numbers-and-punctuation"
        className="h-8 w-20 text-xs"
      />
      <Act
        label={label}
        disabled={disabled || value.trim() === "" || !Number.isFinite(parsed)}
        onPress={() => onSubmit(parsed)}
      />
    </View>
  );
}

/** The actions under a device row. Only devices with something to do have any. */
function DeviceActions({
  kind,
  status,
  run,
  busy,
}: {
  readonly kind: ObservatoryDeviceKind;
  readonly status: ObservatoryStatus;
  readonly run: Run;
  readonly busy: boolean;
}) {
  const caps = status.capabilities;
  switch (kind) {
    case "mount": {
      const parked = status.mount?.parked;
      return (
        <>
          <Act label={parked ? "Unpark" : "Park"} disabled={busy} onPress={() => run({ target: "mount", action: parked ? "unpark" : "park" }, parked ? "Unparked." : "Parking.")} />
          <Act label="Home" disabled={busy} onPress={() => run({ target: "mount", action: "home" }, "Going home.")} />
          <Act label="Stop" disabled={busy} onPress={() => run({ target: "mount", action: "stop" }, "Stopped.")} />
          <Act
            label={status.mount?.tracking ? "Tracking off" : "Tracking on"}
            disabled={busy}
            onPress={() => run({ target: "mount", action: status.mount?.tracking ? "trackingOff" : "trackingOn" }, "Done.")}
          />
        </>
      );
    }
    case "camera":
      return (
        <>
          <NumberAction
            initial={String(status.camera?.targetTemperatureC ?? -10)}
            label="Cool to °C"
            disabled={busy || status.camera?.canSetTemperature === false}
            onSubmit={(temperatureC) => run({ target: "camera", action: "cool", temperatureC }, `Cooling to ${temperatureC}°C.`)}
          />
          <Act label="Warm up" disabled={busy} onPress={() => run({ target: "camera", action: "warm" }, "Warming.")} />
          <NumberAction
            initial="5"
            label="Test shot (s)"
            disabled={busy || status.camera?.exposing === true}
            onSubmit={(durationSec) => run({ target: "camera", action: "capture", durationSec, save: false }, `Exposing ${durationSec}s.`)}
          />
          {status.camera?.exposing ? (
            <Act label="Abort" disabled={busy} onPress={() => run({ target: "camera", action: "abort" }, "Aborted.")} />
          ) : null}
        </>
      );
    case "filterWheel":
      return (
        <>
          {(status.filters ?? []).map((filter) => (
            <Act
              key={filter}
              label={filter}
              selected={status.currentFilter === filter}
              disabled={busy}
              onPress={() => run({ target: "filterWheel", action: "select", filter }, `Filter ${filter}.`)}
            />
          ))}
        </>
      );
    case "focuser": {
      const position = status.focuser?.position;
      return (
        <>
          {caps?.sequencing ? (
            <Act label="Autofocus" disabled={busy} onPress={() => run({ target: "focuser", action: "autofocus" }, "Autofocus started.")} />
          ) : null}
          {position !== undefined ? (
            <>
              <Act label="−100" disabled={busy} onPress={() => run({ target: "focuser", action: "move", position: Math.max(0, position - 100) }, "Moving.")} />
              <Act label="+100" disabled={busy} onPress={() => run({ target: "focuser", action: "move", position: position + 100 }, "Moving.")} />
            </>
          ) : null}
          <Act label="Stop" disabled={busy} onPress={() => run({ target: "focuser", action: "stop" }, "Stopped.")} />
        </>
      );
    }
    case "guider":
      return (
        <>
          <Act label="Start guiding" disabled={busy} onPress={() => run({ target: "guider", action: "start" }, "Guiding.")} />
          <Act label="Calibrate" disabled={busy} onPress={() => run({ target: "guider", action: "start", calibrate: true }, "Calibrating.")} />
          <Act label="Stop" disabled={busy} onPress={() => run({ target: "guider", action: "stop" }, "Stopped.")} />
        </>
      );
    case "flatPanel": {
      const panel = status.flatPanel;
      return (
        <>
          {panel?.supportsOpenClose !== false ? (
            <Act
              label={panel?.coverState === "closed" ? "Open cover" : "Close cover"}
              disabled={busy}
              onPress={() => run({ target: "flatPanel", action: panel?.coverState === "closed" ? "openCover" : "closeCover" }, "Moving cover.")}
            />
          ) : null}
          {panel?.supportsOnOff !== false ? (
            <Act
              label={panel?.lightOn ? "Light off" : "Light on"}
              disabled={busy}
              onPress={() => run({ target: "flatPanel", action: panel?.lightOn ? "lightOff" : "lightOn" }, "Done.")}
            />
          ) : null}
          <NumberAction
            initial={String(panel?.brightness ?? 128)}
            label="Brightness"
            disabled={busy}
            onSubmit={(brightness) => run({ target: "flatPanel", action: "setBrightness", brightness: Math.max(0, Math.round(brightness)) }, "Brightness set.")}
          />
        </>
      );
    }
    case "dome":
      return (
        <>
          <Act label="Open" disabled={busy} onPress={() => run({ target: "dome", action: "open" }, "Opening.")} />
          <Act label="Close" disabled={busy} onPress={() => run({ target: "dome", action: "close" }, "Closing.")} />
          <Act label="Park" disabled={busy} onPress={() => run({ target: "dome", action: "park" }, "Parking.")} />
          <Act label="Stop" disabled={busy} onPress={() => run({ target: "dome", action: "stop" }, "Stopped.")} />
        </>
      );
    default:
      return null;
  }
}

const HAS_ACTIONS = new Set<ObservatoryDeviceKind>(["mount", "camera", "filterWheel", "focuser", "guider", "flatPanel", "dome"]);

type Busy = ObservatoryDeviceKind | "connectAll" | "disconnectAll";

export function EquipmentCard({
  status,
  onSetUp,
}: {
  readonly status: ObservatoryStatus;
  readonly onSetUp: () => void;
}) {
  const { client, activeRigId, refreshStatus } = useNode();
  const [open, setOpen] = React.useState<ObservatoryDeviceKind | null>(null);
  const [showOtherDevices, setShowOtherDevices] = React.useState(false);
  const [busy, setBusy] = React.useState<Busy | null>(null);
  const running = React.useRef(false);
  const [feedback, setFeedback] = React.useState<{ ok: boolean; text: string } | null>(null);
  const { present, missing } = splitDevices(status);
  const online = status.control.state === "online";
  const nina = online && (status.provider === "nina" || status.control.driver.toLowerCase() === "nina");
  // Older nodes and profiles that are temporarily unreadable omit configuration metadata.
  const unverified = nina ? status.devices.filter((device) =>
    device.configured === undefined && !device.connected && !device.name.trim()) : [];
  const rows = [...present, ...unverified.filter((device) => device.kind === "mount" || showOtherDevices)];

  const runCommands = async (
    kind: Busy,
    commands: ReadonlyArray<{ command: ObservatoryEquipmentCommand; label?: string }>,
    done: string,
  ) => {
    if (!client || running.current) return;
    running.current = true;
    setBusy(kind);
    setFeedback(null);
    try {
      const failures: string[] = [];
      let success = done;
      for (const { command, label } of commands) {
        try {
          const res = await client.equipmentCommand(command, activeRigId);
          if (!res.ok) failures.push(label ? `${label}: ${res.detail}` : res.detail);
          else if (kind !== "connectAll" && kind !== "disconnectAll") success = res.message ?? done;
        } catch (cause) {
          const detail = cause instanceof Error ? cause.message : String(cause);
          failures.push(label ? `${label}: ${detail}` : detail);
        }
      }
      setFeedback(failures.length ? { ok: false, text: failures.join("\n") } : { ok: true, text: success });
      await refreshStatus();
    } finally {
      running.current = false;
      setBusy(null);
    }
  };

  const run = (kind: ObservatoryDeviceKind, command: ObservatoryEquipmentCommand, done: string) =>
    runCommands(kind, [{ command }], done);
  const connected = present.filter((device) => device.connected);
  const disconnected = [...present.filter((device) => !device.connected), ...unverified];
  const allConnected = connected.length > 0 && disconnected.length === 0;
  const showDisconnectAll = busy === "disconnectAll" || (busy !== "connectAll" && allConnected);

  return (
    <View className="overflow-hidden rounded-2xl border border-border bg-card">
      <View className="flex-row items-center justify-between border-b border-border px-4 py-3">
        <Text className="text-sm font-semibold">Equipment</Text>
        {online ? (
          <Button
            variant="outline"
            size="sm"
            disabled={busy !== null || (!showDisconnectAll && disconnected.length === 0)}
            onPress={() =>
              showDisconnectAll
                ? void runCommands(
                    "disconnectAll",
                    connected.map(({ kind }) => ({
                      label: DEVICE_LABEL[kind],
                      command: { target: "device", kind, action: "disconnect" },
                    })),
                    "All equipment disconnected.",
                  )
                : void runCommands(
                    "connectAll",
                    disconnected.map(({ kind }) => ({
                      label: DEVICE_LABEL[kind],
                      command: { target: "device", kind, action: "connect" },
                    })),
                    "All equipment connected.",
                  )
            }
          >
            <Text>
              {busy === "connectAll"
                ? "Connecting…"
                : busy === "disconnectAll"
                  ? "Disconnecting…"
                  : showDisconnectAll
                    ? "Disconnect All"
                    : "Connect All"}
            </Text>
          </Button>
        ) : null}
      </View>

      {feedback ? (
        <Text accessibilityLiveRegion="polite" className={cn("px-4 py-2 text-xs", feedback.ok ? "text-muted-foreground" : "text-destructive")}>
          {feedback.text}
        </Text>
      ) : null}

      {rows.map((device) => {
        const Icon = ICON[device.kind];
        const reading =
          !device.connected && busy === device.kind
            ? "Connecting…"
            : device.connected
              ? deviceReading(device.kind, status)
              : "Disconnected";
        const expandable = device.connected && online && HAS_ACTIONS.has(device.kind);
        const isOpen = expandable && open === device.kind;
        return (
          <View key={device.kind} className={cn("border-b border-border", isOpen && "bg-muted/30")}>
            <View className="flex-row items-center gap-3 px-4">
              <Pressable
                disabled={!expandable}
                accessibilityRole={expandable ? "button" : undefined}
                accessibilityState={expandable ? { expanded: isOpen } : undefined}
                onPress={() => setOpen(isOpen ? null : device.kind)}
                className={cn("min-w-0 flex-1 flex-row items-center gap-3 py-3", expandable && "web:hover:bg-muted/30")}
              >
                <View className="size-8 items-center justify-center rounded-lg bg-muted">
                  <Icon size={15} color="#a1a1aa" />
                </View>
                <View className="min-w-0 flex-1">
                  <Text className="text-sm font-medium" numberOfLines={1}>
                    {DEVICE_LABEL[device.kind]}
                    {reading ? <Text className="text-xs text-muted-foreground">{`  ${reading}`}</Text> : null}
                  </Text>
                  {device.name ? (
                    <Text className="text-xs text-muted-foreground" numberOfLines={1}>
                      {device.name}
                    </Text>
                  ) : null}
                </View>
              </Pressable>
              <Switch
                checked={device.connected}
                disabled={!online || busy !== null}
                accessibilityLabel={`${device.connected ? "Disconnect" : "Connect"} ${DEVICE_LABEL[device.kind]}`}
                onCheckedChange={(next) =>
                  void run(
                    device.kind,
                    { target: "device", kind: device.kind, action: next ? "connect" : "disconnect" },
                    next ? "Connected." : "Disconnected.",
                  )
                }
              />
            </View>
            {isOpen ? (
              <View className="flex-row flex-wrap gap-2 px-4 pb-3 pl-15">
                <DeviceActions kind={device.kind} status={status} busy={busy !== null} run={(c, d) => void run(device.kind, c, d)} />
              </View>
            ) : null}
          </View>
        );
      })}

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
            ? "Connect All also tries devices whose setup NINA hasn’t reported."
            : missing.length > 0 && unverified.length === 0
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
