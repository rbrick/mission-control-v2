import type {
  ObservatoryCameraDevice,
  ObservatoryCameraServerAction,
  ObservatoryCameraServerStatus,
} from "@discovery/protocol/observatory";
import type { CameraServerConfig } from "@discovery/protocol/settings";
import { ChevronDown, ChevronUp, Download, Search, Video } from "lucide-react-native";
import * as React from "react";
import { View } from "react-native";

import { Alert, AlertDescription } from "../../components/ui/alert";
import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../../components/ui/card";
import { Input } from "../../components/ui/input";
import { Label } from "../../components/ui/label";
import { Switch } from "../../components/ui/switch";
import { Text } from "../../components/ui/text";
import { useNode } from "../../state/nodeContext";

const errorText = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));

const GAIN_MAX = 1000;
const EXPOSURE_MIN_SEC = 0.1;
const EXPOSURE_MAX_SEC = 60;
const PRESETS = [
  { label: "Default", gain: 100, seconds: 5 },
  { label: "Dark dome", gain: 300, seconds: 20 },
] as const;

/** Parses a typed number, or null when it isn't one in range. */
export function parseSetting(text: string, min: number, max: number): number | null {
  const value = Number(text.trim());
  return text.trim() !== "" && Number.isFinite(value) && value >= min && value <= max ? value : null;
}

/**
 * Gain and the longest exposure the camera may use. Exposure adjusts itself, so these only
 * matter in the dark: a longer max exposure or more gain turns night-time static into a picture.
 */
function ExposureSettings({
  gain,
  maxExposureMs,
  autoExposure,
  disabled,
  onSave,
}: {
  readonly gain: number;
  readonly maxExposureMs: number;
  readonly autoExposure: boolean;
  readonly disabled: boolean;
  readonly onSave: (gain: number, maxExposureMs: number, autoExposure: boolean) => void;
}) {
  const [gainText, setGainText] = React.useState(String(gain));
  const [secondsText, setSecondsText] = React.useState(String(maxExposureMs / 1000));
  const [autoExp, setAutoExp] = React.useState(autoExposure);
  const nextGain = parseSetting(gainText, 0, GAIN_MAX);
  const nextSeconds = parseSetting(secondsText, EXPOSURE_MIN_SEC, EXPOSURE_MAX_SEC);
  const valid = nextGain !== null && nextSeconds !== null;
  const changed =
    valid &&
    (Math.round(nextGain) !== gain ||
      Math.round(nextSeconds * 1000) !== maxExposureMs ||
      autoExp !== autoExposure);

  return (
    <View className="gap-3 rounded-lg border border-border p-3">
      <View className="gap-0.5">
        <Text className="text-sm font-medium">Low light</Text>
        <Text className="text-xs text-muted-foreground">
          {autoExp
            ? "Auto-exposure adjusts up to the max below. If the picture stays grey static at night, turn off auto-exposure to lock the exposure time."
            : "Fixed exposure and gain on every frame. Longer exposures update more slowly; more gain is noisier."}
        </Text>
      </View>
      <View className="flex-row items-center gap-2">
        <Switch checked={autoExp} disabled={disabled} onCheckedChange={setAutoExp} />
        <Text className="text-sm">Auto exposure</Text>
      </View>
      <View className="flex-row flex-wrap gap-3">
        <View className="min-w-32 flex-1 gap-1">
          <Label>Gain</Label>
          <Input
            value={gainText}
            onChangeText={setGainText}
            keyboardType="number-pad"
            accessibilityLabel="Pier camera gain"
            className={nextGain === null ? "border-destructive" : undefined}
          />
          <Text className="text-[11px] text-muted-foreground">{`0–${GAIN_MAX}, in the camera's units`}</Text>
        </View>
        <View className="min-w-32 flex-1 gap-1">
          <Label>{autoExp ? "Max exposure (seconds)" : "Exposure (seconds)"}</Label>
          <Input
            value={secondsText}
            onChangeText={setSecondsText}
            keyboardType="decimal-pad"
            accessibilityLabel="Pier camera max exposure in seconds"
            className={nextSeconds === null ? "border-destructive" : undefined}
          />
          <Text className="text-[11px] text-muted-foreground">{`${EXPOSURE_MIN_SEC}–${EXPOSURE_MAX_SEC} s`}</Text>
        </View>
      </View>
      <View className="flex-row flex-wrap items-center gap-2">
        <Button
          size="sm"
          disabled={disabled || !changed}
          onPress={() => valid && onSave(Math.round(nextGain), Math.round(nextSeconds * 1000), autoExp)}
        >
          <Text>Save</Text>
        </Button>
        {PRESETS.map((preset) => (
          <Button
            key={preset.label}
            variant="ghost"
            size="sm"
            disabled={disabled}
            onPress={() => {
              setGainText(String(preset.gain));
              setSecondsText(String(preset.seconds));
            }}
          >
            <Text>{`${preset.label} · ${preset.gain} / ${preset.seconds} s`}</Text>
          </Button>
        ))}
      </View>
    </View>
  );
}

/**
 * Sets up the pier camera: pick a USB or ZWO camera for the node's bundled RTSP server, or point
 * at an existing RTSP stream.
 */
export function PierCameraSettingsCard() {
  const { client, config, refreshConfig, refreshStatus } = useNode();
  const cameraServer = config?.cameraServer;
  const [server, setServer] = React.useState<ObservatoryCameraServerStatus | null>(null);
  const [devices, setDevices] = React.useState<ReadonlyArray<ObservatoryCameraDevice> | null>(null);
  const [busy, setBusy] = React.useState<ObservatoryCameraServerAction | "save" | null>(null);
  const [message, setMessage] = React.useState<{ ok: boolean; text: string } | null>(null);
  const [advanced, setAdvanced] = React.useState(false);
  const [rtspUrl, setRtspUrl] = React.useState(config?.pierCameraRtspUrl ?? "");

  const runAction = React.useCallback(
    async (action: ObservatoryCameraServerAction) => {
      if (!client) return;
      setBusy(action);
      setMessage(null);
      try {
        const next = await client.cameraServer(action);
        setServer(next);
        if (action === "devices") {
          if (next.devices) setDevices(next.devices);
          else if (next.detail) setMessage({ ok: false, text: next.detail });
        } else if (next.detail && action !== "status") {
          setMessage({ ok: next.running || action === "download", text: next.detail });
        }
        if (action === "start" || action === "stop") await refreshStatus();
      } catch (cause) {
        setMessage({ ok: false, text: errorText(cause) });
      } finally {
        setBusy(null);
      }
    },
    [client, refreshStatus],
  );

  React.useEffect(() => {
    void runAction("status");
  }, [runAction]);

  if (!client || !cameraServer) return null;

  const saveCameraServer = async (
    patch: Partial<CameraServerConfig>,
    extra?: { readonly pierCameraRtspUrl: string },
  ) => {
    setBusy("save");
    setMessage(null);
    try {
      await client.patchConfig({ cameraServer: { ...cameraServer, ...patch }, ...extra });
      await refreshConfig();
      await refreshStatus();
      setMessage({ ok: true, text: "Saved camera settings." });
    } catch (cause) {
      setMessage({ ok: false, text: errorText(cause) });
    } finally {
      setBusy(null);
    }
  };

  // The server reads these when it starts, so a running one is restarted to apply them.
  const saveExposure = async (gain: number, maxExposureMs: number, autoExposure: boolean) => {
    await saveCameraServer({ gain, maxExposureMs, autoExposure });
    if (server?.running) {
      await runAction("stop");
      await runAction("start");
    }
  };

  const selected = devices?.find((device) => device.id === cameraServer.deviceId);
  const notInstalled = server?.installed === false;

  return (
    <Card>
      <CardHeader className="pb-3">
        <View className="flex-row items-center gap-2">
          <Video size={16} color="#a1a1aa" />
          <CardTitle>Pier Camera</CardTitle>
          {server ? (
            <Badge variant={server.running ? "success" : "secondary"}>
              <Text>{server.running ? "Server running" : notInstalled ? "Not installed" : "Stopped"}</Text>
            </Badge>
          ) : null}
        </View>
        <CardDescription>
          Watch the scope live from any device. Pick a USB or ZWO camera plugged into this node, or
          use an RTSP stream you already have.
        </CardDescription>
      </CardHeader>
      <CardContent className="gap-3">
        {notInstalled ? (
          <View className="flex-row flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted/30 p-3">
            <Text className="min-w-40 flex-1 text-xs text-muted-foreground">
              The camera server (astrocam-rtsp) isn&apos;t installed on this node yet.
            </Text>
            <Button size="sm" disabled={busy !== null} onPress={() => void runAction("download")}>
              <Download size={13} color="#18181b" />
              <Text>{busy === "download" ? "Downloading…" : "Download camera server"}</Text>
            </Button>
          </View>
        ) : null}

        <View className="gap-2">
          <View className="flex-row flex-wrap items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              disabled={busy !== null}
              onPress={() => void runAction("devices")}
            >
              <Search size={13} color="#a1a1aa" />
              <Text>{busy === "devices" ? "Preparing camera list…" : "Find cameras"}</Text>
            </Button>
            <Text className="text-xs text-muted-foreground">
              {selected
                ? `Using ${selected.name}`
                : cameraServer.deviceId
                  ? `Using ${cameraServer.deviceId} (${cameraServer.camera})`
                  : "No camera selected"}
            </Text>
          </View>
          {devices && devices.length > 0 ? (
            <View className="flex-row flex-wrap gap-1.5">
              {devices.map((device) => (
                <Button
                  key={device.id}
                  size="sm"
                  variant={device.id === cameraServer.deviceId ? "default" : "outline"}
                  disabled={busy !== null}
                  onPress={() =>
                    void saveCameraServer({ deviceId: device.id, camera: device.driver ?? "usb" })
                  }
                >
                  <Text>{device.name}</Text>
                </Button>
              ))}
            </View>
          ) : null}
          {devices?.length === 0 ? (
            <Text className="text-xs text-muted-foreground">
              No cameras found. For ZWO ASI cameras, install NINA or set the camera SDK location
              under Advanced.
            </Text>
          ) : null}
        </View>

        {cameraServer.camera === "zwo" ? (
          typeof cameraServer.gain === "number" && typeof cameraServer.maxExposureMs === "number" ? (
            <ExposureSettings
              key={`${cameraServer.gain}-${cameraServer.maxExposureMs}-${cameraServer.autoExposure ?? true}`}
              gain={cameraServer.gain}
              maxExposureMs={cameraServer.maxExposureMs}
              autoExposure={cameraServer.autoExposure ?? true}
              disabled={busy !== null}
              onSave={(gain, maxExposureMs, autoExposure) => void saveExposure(gain, maxExposureMs, autoExposure)}
            />
          ) : (
            <Alert variant="warning">
              <AlertDescription>
                Low-light gain and max exposure controls require a newer version of the rig PC node.
                Update the rig PC (check Settings → Versions) to apply custom exposure settings.
              </AlertDescription>
            </Alert>
          )
        ) : null}

        <View className="flex-row flex-wrap gap-2">
          {server?.running ? (
            <Button
              variant="destructive"
              size="sm"
              disabled={busy !== null}
              onPress={() => void runAction("stop")}
            >
              <Text>Stop server</Text>
            </Button>
          ) : (
            <Button
              size="sm"
              disabled={busy !== null || (!cameraServer.deviceId && cameraServer.camera !== "test-pattern")}
              onPress={() => void runAction("start")}
            >
              <Text>{busy === "start" ? "Starting…" : "Start server"}</Text>
            </Button>
          )}
          <Button variant="ghost" size="sm" onPress={() => setAdvanced((prev) => !prev)}>
            {advanced ? (
              <ChevronUp size={13} color="#a1a1aa" />
            ) : (
              <ChevronDown size={13} color="#a1a1aa" />
            )}
            <Text>Advanced</Text>
          </Button>
        </View>

        {advanced ? (
          <View className="gap-3 rounded-lg border border-border bg-muted/20 p-3">
            <View className="gap-1">
              <Label>RTSP stream URL</Label>
              <Input
                value={rtspUrl}
                onChangeText={setRtspUrl}
                autoCapitalize="none"
                placeholder="rtsp://127.0.0.1:8554/piercam (the node's own server)"
              />
            </View>
            <Text className="text-xs text-muted-foreground">
              Custom camera server binary or ZWO SDK paths are configured locally in config.json on
              the rig PC.
            </Text>
            <View className="flex-row items-center gap-2">
              <Switch
                checked={cameraServer.autoWhiteBalance}
                disabled={busy !== null}
                onCheckedChange={(next) => void saveCameraServer({ autoWhiteBalance: next })}
              />
              <Text className="text-sm">Auto white balance</Text>
            </View>
            <View className="flex-row flex-wrap gap-2">
              <Button
                variant="outline"
                size="sm"
                disabled={busy !== null}
                onPress={() =>
                  void saveCameraServer({}, { pierCameraRtspUrl: rtspUrl.trim() })
                }
              >
                <Text>Save</Text>
              </Button>
              <Button
                variant="ghost"
                size="sm"
                disabled={busy !== null}
                onPress={() => void saveCameraServer({ camera: "test-pattern", deviceId: "" })}
              >
                <Text>Use test pattern</Text>
              </Button>
            </View>
          </View>
        ) : null}

        {message ? (
          <Alert variant={message.ok ? "default" : "destructive"}>
            <AlertDescription>{message.text}</AlertDescription>
          </Alert>
        ) : null}
      </CardContent>
    </Card>
  );
}
