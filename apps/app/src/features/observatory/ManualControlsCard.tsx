import type {
  ObservatoryDeviceKind,
  ObservatoryEquipmentCommand,
  ObservatoryStatus,
} from "@mission-control/protocol/observatory";
import { ChevronDown, ChevronUp, SlidersHorizontal } from "lucide-react-native";
import * as React from "react";
import { Pressable, View } from "react-native";

import { Alert, AlertDescription } from "../../components/ui/alert";
import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "../../components/ui/card";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "../../components/ui/collapsible";
import { Input } from "../../components/ui/input";
import { Text } from "../../components/ui/text";
import { useNode } from "../../state/nodeContext";

function DeviceSection({
  title,
  summary,
  connected,
  open,
  onOpenChange,
  busy,
  onToggleConnection,
  children,
}: {
  readonly title: string;
  readonly summary?: string | undefined;
  readonly connected: boolean;
  readonly open: boolean;
  readonly onOpenChange: (next: boolean) => void;
  readonly busy: boolean;
  readonly onToggleConnection: () => void;
  readonly children?: React.ReactNode;
}) {
  return (
    <Collapsible open={open} onOpenChange={onOpenChange} className="rounded-lg border border-border bg-muted/30">
      <CollapsibleTrigger asChild>
        <Pressable className="flex-row items-center justify-between gap-2 px-3 py-2.5">
          <View className="min-w-0 flex-1 flex-row items-center gap-2">
            <View
              className="h-2 w-2 rounded-full"
              style={{ backgroundColor: connected ? "#22c55e" : "#71717a" }}
            />
            <Text className="text-xs font-medium text-foreground">{title}</Text>
            {summary ? (
              <Text className="text-xs text-muted-foreground" numberOfLines={1}>
                {`· ${summary}`}
              </Text>
            ) : null}
          </View>
          {open ? <ChevronUp size={14} color="#a1a1aa" /> : <ChevronDown size={14} color="#a1a1aa" />}
        </Pressable>
      </CollapsibleTrigger>
      <CollapsibleContent className="gap-3 border-t border-border px-3 pb-3 pt-2.5">
        <View className="flex-row items-center justify-between">
          <Badge variant={connected ? "success" : "secondary"}>
            <Text>{connected ? "Connected" : "Disconnected"}</Text>
          </Badge>
          <Button variant="outline" size="sm" disabled={busy} onPress={onToggleConnection}>
            <Text>{connected ? "Disconnect" : "Connect"}</Text>
          </Button>
        </View>
        {children}
      </CollapsibleContent>
    </Collapsible>
  );
}

export function ManualControlsCard({ status }: { readonly status: ObservatoryStatus }) {
  const { client, activeRigId, refreshStatus } = useNode();
  const [expanded, setExpanded] = React.useState<ObservatoryDeviceKind | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [feedback, setFeedback] = React.useState<{
    readonly ok: boolean;
    readonly message: string;
  } | null>(null);

  const [exposureSec, setExposureSec] = React.useState("5");
  const [gain, setGain] = React.useState("");
  const [targetTemp, setTargetTemp] = React.useState(() =>
    status.camera?.targetTemperatureC !== undefined
      ? String(status.camera.targetTemperatureC)
      : "-10",
  );
  const [focuserPos, setFocuserPos] = React.useState(() =>
    status.focuser !== undefined ? String(status.focuser.position) : "0",
  );
  const [flatBrightness, setFlatBrightness] = React.useState(() =>
    status.flatPanel !== undefined ? String(status.flatPanel.brightness) : "128",
  );

  if (!client || status.control.state !== "online") return null;

  const isConnected = (kind: ObservatoryDeviceKind) =>
    status.devices.some((device) => device.kind === kind && device.connected);

  const runCommand = async (command: ObservatoryEquipmentCommand, successMsg: string) => {
    setBusy(true);
    setFeedback(null);
    try {
      const res = await client.equipmentCommand(command, activeRigId);
      setFeedback(
        res.ok
          ? { ok: true, message: res.message ?? successMsg }
          : { ok: false, message: res.detail },
      );
      await refreshStatus();
    } catch (cause) {
      setFeedback({
        ok: false,
        message: cause instanceof Error ? cause.message : String(cause),
      });
    } finally {
      setBusy(false);
    }
  };

  const toggleConnection = (kind: ObservatoryDeviceKind) => {
    const connected = isConnected(kind);
    void runCommand(
      { target: "device", kind, action: connected ? "disconnect" : "connect" },
      connected ? "Disconnected." : "Connected.",
    );
  };

  const mountConnected = isConnected("mount");
  const cameraConnected = isConnected("camera");
  const wheelConnected = isConnected("filterWheel");
  const focuserConnected = isConnected("focuser");
  const guiderConnected = isConnected("guider");
  const flatConnected = isConnected("flatPanel");
  const domeConnected = isConnected("dome");

  const caps = status.capabilities;

  return (
    <Card>
      <CardHeader className="flex-row items-center gap-2 pb-3">
        <SlidersHorizontal size={16} color="#a1a1aa" />
        <CardTitle>Manual Controls</CardTitle>
      </CardHeader>
      <CardContent className="gap-2.5">
        <DeviceSection
          title="Mount"
          summary={
            status.mount
              ? status.mount.parked
                ? "Parked"
                : status.mount.tracking
                  ? "Tracking"
                  : "Idle"
              : undefined
          }
          connected={mountConnected}
          open={expanded === "mount"}
          onOpenChange={(open) => setExpanded(open ? "mount" : null)}
          busy={busy}
          onToggleConnection={() => toggleConnection("mount")}
        >
          <View className="flex-row flex-wrap gap-2">
            <Button
              variant="secondary"
              size="sm"
              disabled={busy || !mountConnected}
              onPress={() =>
                void runCommand(
                  { target: "mount", action: status.mount?.parked ? "unpark" : "park" },
                  status.mount?.parked ? "Mount unparked." : "Mount parked.",
                )
              }
            >
              <Text>{status.mount?.parked ? "Unpark" : "Park"}</Text>
            </Button>
            <Button
              variant="secondary"
              size="sm"
              disabled={busy || !mountConnected}
              onPress={() => void runCommand({ target: "mount", action: "home" }, "Homing mount.")}
            >
              <Text>Go home</Text>
            </Button>
            <Button
              variant="secondary"
              size="sm"
              disabled={busy || !mountConnected}
              onPress={() =>
                void runCommand(
                  {
                    target: "mount",
                    action: status.mount?.tracking ? "trackingOff" : "trackingOn",
                  },
                  status.mount?.tracking ? "Tracking disabled." : "Tracking enabled.",
                )
              }
            >
              <Text>{status.mount?.tracking ? "Tracking off" : "Track"}</Text>
            </Button>
            <Button
              variant="destructive"
              size="sm"
              disabled={busy || !mountConnected}
              onPress={() => void runCommand({ target: "mount", action: "stop" }, "Mount stopped.")}
            >
              <Text>Stop</Text>
            </Button>
          </View>
        </DeviceSection>

        <DeviceSection
          title="Camera"
          summary={
            status.camera
              ? [
                  status.camera.exposing ? "Exposing" : "Idle",
                  status.camera.temperatureC !== undefined
                    ? `${status.camera.temperatureC.toFixed(1)}°C`
                    : null,
                ]
                  .filter(Boolean)
                  .join(" · ")
              : undefined
          }
          connected={cameraConnected}
          open={expanded === "camera"}
          onOpenChange={(open) => setExpanded(open ? "camera" : null)}
          busy={busy}
          onToggleConnection={() => toggleConnection("camera")}
        >
          <View className="flex-row flex-wrap items-center gap-2">
            <Input
              value={exposureSec}
              onChangeText={setExposureSec}
              keyboardType="numeric"
              placeholder="Sec"
              className="h-8 w-20 text-xs"
            />
            <Input
              value={gain}
              onChangeText={setGain}
              keyboardType="numeric"
              placeholder="Gain"
              className="h-8 w-20 text-xs"
            />
            <Button
              size="sm"
              disabled={busy || !cameraConnected}
              onPress={() => {
                const dur = Number(exposureSec);
                const parsedGain = gain.trim() === "" ? undefined : Number(gain);
                if (!Number.isFinite(dur) || dur <= 0) {
                  setFeedback({ ok: false, message: "Enter a positive exposure time." });
                  return;
                }
                if (
                  parsedGain !== undefined &&
                  (!Number.isInteger(parsedGain) || parsedGain < 0)
                ) {
                  setFeedback({ ok: false, message: "Gain must be a non-negative integer." });
                  return;
                }
                void runCommand(
                  {
                    target: "camera",
                    action: "capture",
                    durationSec: dur,
                    ...(parsedGain === undefined ? {} : { gain: parsedGain }),
                    save: true,
                  },
                  `Started ${dur}s exposure.`,
                );
              }}
            >
              <Text>Expose</Text>
            </Button>
            {status.camera?.exposing ? (
              <Button
                variant="destructive"
                size="sm"
                disabled={busy}
                onPress={() =>
                  void runCommand({ target: "camera", action: "abort" }, "Exposure aborted.")
                }
              >
                <Text>Abort</Text>
              </Button>
            ) : null}
          </View>
          <View className="flex-row flex-wrap items-center gap-2">
            <Input
              value={targetTemp}
              onChangeText={setTargetTemp}
              keyboardType="numbers-and-punctuation"
              placeholder="-10"
              className="h-8 w-20 text-xs"
            />
            <Button
              variant="secondary"
              size="sm"
              disabled={busy || !cameraConnected || status.camera?.canSetTemperature === false}
              onPress={() => {
                const temp = Number(targetTemp);
                if (!Number.isFinite(temp) || temp < -50 || temp > 30) {
                  setFeedback({ ok: false, message: "Temperature must be between -50°C and 30°C." });
                  return;
                }
                void runCommand(
                  { target: "camera", action: "cool", temperatureC: temp },
                  `Cooling to ${temp}°C.`,
                );
              }}
            >
              <Text>Cool</Text>
            </Button>
            <Button
              variant="secondary"
              size="sm"
              disabled={busy || !cameraConnected}
              onPress={() =>
                void runCommand({ target: "camera", action: "warm" }, "Warming camera.")
              }
            >
              <Text>Warm</Text>
            </Button>
          </View>
        </DeviceSection>

        <DeviceSection
          title="Filter Wheel"
          summary={status.currentFilter}
          connected={wheelConnected}
          open={expanded === "filterWheel"}
          onOpenChange={(open) => setExpanded(open ? "filterWheel" : null)}
          busy={busy}
          onToggleConnection={() => toggleConnection("filterWheel")}
        >
          <View className="flex-row flex-wrap gap-2">
            {(status.filters ?? []).map((filter) => (
              <Button
                key={filter}
                variant={status.currentFilter === filter ? "default" : "outline"}
                size="sm"
                disabled={busy || !wheelConnected}
                onPress={() =>
                  void runCommand(
                    { target: "filterWheel", action: "select", filter },
                    `Selected filter ${filter}.`,
                  )
                }
              >
                <Text>{filter}</Text>
              </Button>
            ))}
          </View>
        </DeviceSection>

        <DeviceSection
          title="Focuser"
          summary={status.focuser ? String(status.focuser.position) : undefined}
          connected={focuserConnected}
          open={expanded === "focuser"}
          onOpenChange={(open) => setExpanded(open ? "focuser" : null)}
          busy={busy}
          onToggleConnection={() => toggleConnection("focuser")}
        >
          <View className="flex-row flex-wrap items-center gap-2">
            <Input
              value={focuserPos}
              onChangeText={setFocuserPos}
              keyboardType="numeric"
              className="h-8 w-24 text-xs"
            />
            <Button
              variant="secondary"
              size="sm"
              disabled={busy || !focuserConnected}
              onPress={() => {
                const pos = Number(focuserPos);
                if (!Number.isInteger(pos) || pos < 0) {
                  setFeedback({ ok: false, message: "Enter a non-negative integer position." });
                  return;
                }
                void runCommand(
                  { target: "focuser", action: "move", position: pos },
                  `Moving focuser to ${pos}.`,
                );
              }}
            >
              <Text>Move</Text>
            </Button>
            <Button
              variant="outline"
              size="sm"
              disabled={busy || !focuserConnected || status.focuser === undefined}
              onPress={() => {
                const next = Math.max(0, (status.focuser?.position ?? 0) - 100);
                setFocuserPos(String(next));
                void runCommand(
                  { target: "focuser", action: "move", position: next },
                  `Moved focuser to ${next}.`,
                );
              }}
            >
              <Text>-100</Text>
            </Button>
            <Button
              variant="outline"
              size="sm"
              disabled={busy || !focuserConnected || status.focuser === undefined}
              onPress={() => {
                const next = (status.focuser?.position ?? 0) + 100;
                setFocuserPos(String(next));
                void runCommand(
                  { target: "focuser", action: "move", position: next },
                  `Moved focuser to ${next}.`,
                );
              }}
            >
              <Text>+100</Text>
            </Button>
            {caps?.sequencing ? (
              <Button
                variant="secondary"
                size="sm"
                disabled={busy || !focuserConnected}
                onPress={() =>
                  void runCommand({ target: "focuser", action: "autofocus" }, "Autofocus started.")
                }
              >
                <Text>Autofocus</Text>
              </Button>
            ) : null}
            <Button
              variant="destructive"
              size="sm"
              disabled={busy || !focuserConnected}
              onPress={() =>
                void runCommand({ target: "focuser", action: "stop" }, "Focuser stopped.")
              }
            >
              <Text>Stop</Text>
            </Button>
          </View>
        </DeviceSection>

        {caps?.guiding || guiderConnected ? (
          <DeviceSection
            title="Guider"
            connected={guiderConnected}
            open={expanded === "guider"}
            onOpenChange={(open) => setExpanded(open ? "guider" : null)}
            busy={busy}
            onToggleConnection={() => toggleConnection("guider")}
          >
            <View className="flex-row flex-wrap gap-2">
              <Button
                size="sm"
                disabled={busy || !guiderConnected}
                onPress={() =>
                  void runCommand({ target: "guider", action: "start" }, "Guiding started.")
                }
              >
                <Text>Start guiding</Text>
              </Button>
              <Button
                variant="secondary"
                size="sm"
                disabled={busy || !guiderConnected}
                onPress={() =>
                  void runCommand(
                    { target: "guider", action: "start", calibrate: true },
                    "Calibrating guider.",
                  )
                }
              >
                <Text>Calibrate</Text>
              </Button>
              <Button
                variant="destructive"
                size="sm"
                disabled={busy || !guiderConnected}
                onPress={() =>
                  void runCommand({ target: "guider", action: "stop" }, "Guiding stopped.")
                }
              >
                <Text>Stop</Text>
              </Button>
            </View>
          </DeviceSection>
        ) : null}

        {status.flatPanel || status.devices.some((device) => device.kind === "flatPanel") ? (
          <DeviceSection
            title="Flat Panel"
            summary={
              status.flatPanel
                ? `${status.flatPanel.coverState} · ${status.flatPanel.lightOn ? "Light on" : "Light off"}`
                : undefined
            }
            connected={flatConnected}
            open={expanded === "flatPanel"}
            onOpenChange={(open) => setExpanded(open ? "flatPanel" : null)}
            busy={busy}
            onToggleConnection={() => toggleConnection("flatPanel")}
          >
            <View className="flex-row flex-wrap gap-2">
              {status.flatPanel?.supportsOpenClose !== false ? (
                <>
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={busy || !flatConnected}
                    onPress={() =>
                      void runCommand(
                        { target: "flatPanel", action: "openCover" },
                        "Opening cover.",
                      )
                    }
                  >
                    <Text>Open cover</Text>
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={busy || !flatConnected}
                    onPress={() =>
                      void runCommand(
                        { target: "flatPanel", action: "closeCover" },
                        "Closing cover.",
                      )
                    }
                  >
                    <Text>Close cover</Text>
                  </Button>
                </>
              ) : null}
              {status.flatPanel?.supportsOnOff !== false ? (
                <>
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={busy || !flatConnected}
                    onPress={() =>
                      void runCommand(
                        { target: "flatPanel", action: "lightOn" },
                        "Flat light on.",
                      )
                    }
                  >
                    <Text>Light on</Text>
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={busy || !flatConnected}
                    onPress={() =>
                      void runCommand(
                        { target: "flatPanel", action: "lightOff" },
                        "Flat light off.",
                      )
                    }
                  >
                    <Text>Light off</Text>
                  </Button>
                </>
              ) : null}
            </View>
            <View className="flex-row items-center gap-2">
              <Input
                value={flatBrightness}
                onChangeText={setFlatBrightness}
                keyboardType="numeric"
                className="h-8 w-24 text-xs"
              />
              <Button
                variant="outline"
                size="sm"
                disabled={busy || !flatConnected}
                onPress={() => {
                  const val = Number(flatBrightness);
                  if (!Number.isInteger(val) || val < 0) {
                    setFeedback({ ok: false, message: "Enter a non-negative integer brightness." });
                    return;
                  }
                  void runCommand(
                    { target: "flatPanel", action: "setBrightness", brightness: val },
                    `Brightness set to ${val}.`,
                  );
                }}
              >
                <Text>Set brightness</Text>
              </Button>
            </View>
          </DeviceSection>
        ) : null}

        {status.devices.some((device) => device.kind === "dome" && device.name !== "") ? (
          <DeviceSection
            title="Dome"
            connected={domeConnected}
            open={expanded === "dome"}
            onOpenChange={(open) => setExpanded(open ? "dome" : null)}
            busy={busy}
            onToggleConnection={() => toggleConnection("dome")}
          >
            <View className="flex-row flex-wrap gap-2">
              <Button
                variant="secondary"
                size="sm"
                disabled={busy || !domeConnected}
                onPress={() =>
                  void runCommand({ target: "dome", action: "open" }, "Opening dome.")
                }
              >
                <Text>Open</Text>
              </Button>
              <Button
                variant="secondary"
                size="sm"
                disabled={busy || !domeConnected}
                onPress={() =>
                  void runCommand({ target: "dome", action: "close" }, "Closing dome.")
                }
              >
                <Text>Close</Text>
              </Button>
              <Button
                variant="secondary"
                size="sm"
                disabled={busy || !domeConnected}
                onPress={() =>
                  void runCommand({ target: "dome", action: "park" }, "Parking dome.")
                }
              >
                <Text>Park</Text>
              </Button>
              <Button
                variant="destructive"
                size="sm"
                disabled={busy || !domeConnected}
                onPress={() =>
                  void runCommand({ target: "dome", action: "stop" }, "Dome stopped.")
                }
              >
                <Text>Stop</Text>
              </Button>
            </View>
          </DeviceSection>
        ) : null}

        {feedback ? (
          <Alert variant={feedback.ok ? "default" : "destructive"}>
            <AlertDescription>{feedback.message}</AlertDescription>
          </Alert>
        ) : null}
      </CardContent>
    </Card>
  );
}
