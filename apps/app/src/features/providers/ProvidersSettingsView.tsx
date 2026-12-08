import type { ObservatoryProviderKind } from "@mission-control/protocol/observatory";
import type { RigConfig } from "@mission-control/protocol/settings";
import { Plus, Server, Trash2 } from "lucide-react-native";
import * as React from "react";
import { View } from "react-native";

import { Alert, AlertDescription } from "../../components/ui/alert";
import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../../components/ui/card";
import { Input } from "../../components/ui/input";
import { Label } from "../../components/ui/label";
import { Separator } from "../../components/ui/separator";
import { Switch } from "../../components/ui/switch";
import { Text } from "../../components/ui/text";
import { useNode } from "../../state/nodeContext";

export function ProvidersSettingsView() {
  const { client, config, refreshConfig, refreshStatus } = useNode();

  const [newProvider, setNewProvider] = React.useState<ObservatoryProviderKind>("nina");
  const [newId, setNewId] = React.useState("");
  const [newName, setNewName] = React.useState("");
  const [ninaHost, setNinaHost] = React.useState("127.0.0.1");
  const [ninaPort, setNinaPort] = React.useState("1888");
  const [ninaExe, setNinaExe] = React.useState("");
  const [ninaAutoStart, setNinaAutoStart] = React.useState(true);
  const [ascomUrl, setAscomUrl] = React.useState("http://127.0.0.1:11111");
  const [indiHost, setIndiHost] = React.useState("127.0.0.1");
  const [indiPort, setIndiPort] = React.useState("7624");

  const [pierRtspUrl, setPierRtspUrl] = React.useState(config?.pierCameraRtspUrl ?? "");
  const [busy, setBusy] = React.useState(false);
  const [feedback, setFeedback] = React.useState<{
    readonly ok: boolean;
    readonly text: string;
  } | null>(null);

  React.useEffect(() => {
    setPierRtspUrl(config?.pierCameraRtspUrl ?? "");
  }, [config?.pierCameraRtspUrl]);

  if (!client) return null;

  const rigs = config?.rigs ?? [];

  const handleDetectNina = async () => {
    setBusy(true);
    try {
      const res = await client.detectNina();
      if (res.paths[0]) {
        setNinaExe(res.paths[0]);
        setFeedback({ ok: true, text: `Detected NINA at ${res.paths[0]}` });
      } else {
        setFeedback({ ok: false, text: "No local NINA.exe installation detected." });
      }
    } catch (cause) {
      setFeedback({ ok: false, text: cause instanceof Error ? cause.message : String(cause) });
    } finally {
      setBusy(false);
    }
  };

  const handleAddRig = async () => {
    const id = (newId.trim() || `${newProvider}-${rigs.length + 1}`)
      .toLowerCase()
      .replace(/[^a-z0-9-_]/g, "-");
    const name = newName.trim() || `${newProvider.toUpperCase()} Rig`;
    if (rigs.some((r) => r.id === id)) {
      setFeedback({ ok: false, text: `A rig with id "${id}" already exists.` });
      return;
    }

    let nextRig: RigConfig;
    if (newProvider === "nina") {
      const port = Number(ninaPort);
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        setFeedback({ ok: false, text: "Enter a valid NINA port (1-65535)." });
        return;
      }
      nextRig = {
        id,
        name,
        provider: "nina",
        host: ninaHost.trim() || "127.0.0.1",
        port,
        executablePath: ninaExe.trim(),
        profileId: "",
        autoStart: ninaAutoStart,
      };
    } else if (newProvider === "ascom") {
      if (!ascomUrl.trim()) {
        setFeedback({ ok: false, text: "Enter the ASCOM Alpaca base URL." });
        return;
      }
      nextRig = {
        id,
        name,
        provider: "ascom",
        baseUrl: ascomUrl.trim(),
      };
    } else {
      const port = Number(indiPort);
      if (!indiHost.trim() || !Number.isInteger(port) || port < 1 || port > 65535) {
        setFeedback({ ok: false, text: "Enter a valid INDI host and port." });
        return;
      }
      nextRig = {
        id,
        name,
        provider: "indi",
        host: indiHost.trim(),
        port,
      };
    }

    setBusy(true);
    setFeedback(null);
    try {
      await client.patchConfig({
        rigs: [...rigs, nextRig],
        defaultRigId: config?.defaultRigId ?? nextRig.id,
      });
      setNewId("");
      setNewName("");
      await refreshConfig();
      await refreshStatus();
      setFeedback({ ok: true, text: `Added ${name} (${nextRig.provider.toUpperCase()}).` });
    } catch (cause) {
      setFeedback({ ok: false, text: cause instanceof Error ? cause.message : String(cause) });
    } finally {
      setBusy(false);
    }
  };

  const handleRemoveRig = async (id: string) => {
    setBusy(true);
    setFeedback(null);
    try {
      const remaining = rigs.filter((r) => r.id !== id);
      const nextDefault =
        config?.defaultRigId === id ? remaining[0]?.id : config?.defaultRigId;
      await client.patchConfig({
        rigs: remaining,
        ...(nextDefault ? { defaultRigId: nextDefault } : {}),
      });
      await refreshConfig();
      await refreshStatus();
      setFeedback({ ok: true, text: `Removed rig "${id}".` });
    } catch (cause) {
      setFeedback({ ok: false, text: cause instanceof Error ? cause.message : String(cause) });
    } finally {
      setBusy(false);
    }
  };

  const handleSaveCameraUrl = async () => {
    setBusy(true);
    setFeedback(null);
    try {
      await client.patchConfig({ pierCameraRtspUrl: pierRtspUrl.trim() });
      await refreshConfig();
      await refreshStatus();
      setFeedback({ ok: true, text: "Updated pier camera RTSP URL." });
    } catch (cause) {
      setFeedback({ ok: false, text: cause instanceof Error ? cause.message : String(cause) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <View className="gap-4">
      {feedback ? (
        <Alert variant={feedback.ok ? "default" : "destructive"}>
          <AlertDescription>{feedback.text}</AlertDescription>
        </Alert>
      ) : null}

      <Card>
        <CardHeader className="pb-3">
          <View className="flex-row items-center gap-2">
            <Server size={16} color="#a1a1aa" />
            <CardTitle>Configured Observatory Providers</CardTitle>
          </View>
          <CardDescription>
            Manage NINA, ASCOM Alpaca, and INDI telescope control connections hosted by this node.
          </CardDescription>
        </CardHeader>
        <CardContent className="gap-3">
          {rigs.length === 0 ? (
            <Text className="text-xs text-muted-foreground">
              No observatory rigs configured yet. Add one below.
            </Text>
          ) : (
            rigs.map((rig) => (
              <View
                key={rig.id}
                className="flex-row items-center justify-between gap-2 rounded-lg border border-border bg-muted/30 p-3"
              >
                <View className="min-w-0 flex-1 gap-0.5">
                  <View className="flex-row items-center gap-2">
                    <Text className="text-sm font-semibold">{rig.name}</Text>
                    <Badge variant="outline">
                      <Text>{rig.provider.toUpperCase()}</Text>
                    </Badge>
                    {config?.defaultRigId === rig.id ? (
                      <Badge variant="secondary">
                        <Text>Default</Text>
                      </Badge>
                    ) : null}
                  </View>
                  <Text className="text-xs text-muted-foreground" numberOfLines={1}>
                    {rig.provider === "ascom"
                      ? rig.baseUrl
                      : `${rig.host}:${rig.port}`}
                  </Text>
                </View>
                <Button
                  variant="ghost"
                  size="icon"
                  disabled={busy}
                  onPress={() => void handleRemoveRig(rig.id)}
                >
                  <Trash2 size={15} color="#ef4444" />
                </Button>
              </View>
            ))
          )}

          <Separator className="my-1" />

          <Text className="text-sm font-semibold">Add Provider Rig</Text>
          <View className="flex-row gap-2">
            {(["nina", "ascom", "indi"] as const).map((kind) => (
              <Button
                key={kind}
                variant={newProvider === kind ? "default" : "outline"}
                size="sm"
                onPress={() => setNewProvider(kind)}
              >
                <Text>{kind === "ascom" ? "ASCOM Alpaca" : kind.toUpperCase()}</Text>
              </Button>
            ))}
          </View>

          <View className="flex-row flex-wrap gap-3">
            <View className="min-w-[160px] flex-1 gap-1.5">
              <Label>Rig Name</Label>
              <Input
                value={newName}
                onChangeText={setNewName}
                placeholder="e.g. RedCat 91 Pier"
              />
            </View>
            <View className="min-w-[140px] flex-1 gap-1.5">
              <Label>Rig ID (optional)</Label>
              <Input
                value={newId}
                onChangeText={setNewId}
                autoCapitalize="none"
                placeholder="e.g. redcat"
              />
            </View>
          </View>

          {newProvider === "nina" ? (
            <View className="gap-3">
              <View className="flex-row flex-wrap gap-3">
                <View className="min-w-[160px] flex-1 gap-1.5">
                  <Label>NINA Host</Label>
                  <Input value={ninaHost} onChangeText={setNinaHost} autoCapitalize="none" />
                </View>
                <View className="w-28 gap-1.5">
                  <Label>API Port</Label>
                  <Input
                    value={ninaPort}
                    onChangeText={setNinaPort}
                    keyboardType="numeric"
                  />
                </View>
              </View>
              <View className="gap-1.5">
                <Label>NINA Executable Path (optional)</Label>
                <View className="flex-row gap-2">
                  <Input
                    className="flex-1"
                    value={ninaExe}
                    onChangeText={setNinaExe}
                    placeholder="C:\Program Files\N.I.N.A...\NINA.exe"
                    autoCapitalize="none"
                  />
                  <Button variant="outline" size="sm" disabled={busy} onPress={() => void handleDetectNina()}>
                    <Text>Detect</Text>
                  </Button>
                </View>
              </View>
              <View className="flex-row items-center justify-between">
                <Label>Auto-start NINA when local</Label>
                <Switch checked={ninaAutoStart} onCheckedChange={setNinaAutoStart} />
              </View>
            </View>
          ) : newProvider === "ascom" ? (
            <View className="gap-1.5">
              <Label>ASCOM Alpaca Base URL</Label>
              <Input
                value={ascomUrl}
                onChangeText={setAscomUrl}
                autoCapitalize="none"
                placeholder="http://127.0.0.1:11111"
              />
            </View>
          ) : (
            <View className="flex-row flex-wrap gap-3">
              <View className="min-w-[160px] flex-1 gap-1.5">
                <Label>INDI Server Host</Label>
                <Input
                  value={indiHost}
                  onChangeText={setIndiHost}
                  autoCapitalize="none"
                  placeholder="127.0.0.1"
                />
              </View>
              <View className="w-28 gap-1.5">
                <Label>INDI Port</Label>
                <Input value={indiPort} onChangeText={setIndiPort} keyboardType="numeric" />
              </View>
            </View>
          )}

          <Button disabled={busy} onPress={() => void handleAddRig()}>
            <Plus size={14} color="#18181b" />
            <Text>Add Rig</Text>
          </Button>
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="pb-3">
          <CardTitle>Pier Camera RTSP</CardTitle>
          <CardDescription>
            Optional H.264 RTSP URL streamed through the node over WebSocket to any connected client.
          </CardDescription>
        </CardHeader>
        <CardContent className="gap-3">
          <View className="flex-row gap-2">
            <Input
              className="flex-1"
              value={pierRtspUrl}
              onChangeText={setPierRtspUrl}
              autoCapitalize="none"
              placeholder="rtsp://127.0.0.1:8554/piercam"
            />
            <Button variant="outline" disabled={busy} onPress={() => void handleSaveCameraUrl()}>
              <Text>Save</Text>
            </Button>
          </View>
        </CardContent>
      </Card>
    </View>
  );
}
