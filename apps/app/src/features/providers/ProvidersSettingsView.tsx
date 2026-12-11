import type {
  ObservatoryDiscoveryReport,
  ObservatoryProviderKind,
} from "@discovery/protocol/observatory";
import type { RigConfig } from "@discovery/protocol/settings";
import { Pencil, Plus, Search, Server } from "lucide-react-native";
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
import { DeleteTelescopeButton } from "./DeleteTelescopeButton";
import { PierCameraSettingsCard } from "./PierCameraSettingsCard";
import { RigEditForm } from "./RigEditForm";

export function ProvidersSettingsView({ currentRigId }: { readonly currentRigId?: string } = {}) {
  const { client, config, status, refreshConfig, refreshStatus } = useNode();

  const [newProvider, setNewProvider] = React.useState<ObservatoryProviderKind>("nina");
  const [newId, setNewId] = React.useState("");
  const [newName, setNewName] = React.useState("");
  const [ninaHost, setNinaHost] = React.useState("127.0.0.1");
  const [ninaPort, setNinaPort] = React.useState("1888");
  const [ninaExe, setNinaExe] = React.useState("");
  const [ninaProfileId, setNinaProfileId] = React.useState("");
  const [ninaAutoStart, setNinaAutoStart] = React.useState(true);
  const [ninaProfiles, setNinaProfiles] = React.useState<ReadonlyArray<{
    readonly id: string;
    readonly name: string;
  }> | null>(null);
  const [discoveryReport, setDiscoveryReport] = React.useState<ObservatoryDiscoveryReport | null>(
    null,
  );
  const [ascomUrl, setAscomUrl] = React.useState("http://127.0.0.1:11111");
  const [indiHost, setIndiHost] = React.useState("127.0.0.1");
  const [indiPort, setIndiPort] = React.useState("7624");

  const [busy, setBusy] = React.useState(false);
  const [editingRigId, setEditingRigId] = React.useState<string | null>(null);
  const [feedback, setFeedback] = React.useState<{
    readonly ok: boolean;
    readonly text: string;
  } | null>(null);

  if (!client) return null;

  const rigs = config?.rigs ?? [];

  const handleAutoSetup = async () => {
    setBusy(true);
    setFeedback(null);
    try {
      const res = await client.autoSetup();
      setDiscoveryReport(res.discovery);
      await refreshConfig();
      await refreshStatus();
      setFeedback({
        ok: true,
        text:
          res.added.length > 0
            ? `Added ${res.added.length} detected rig(s): ${res.added.map((r) => r.name).join(", ")}.`
            : res.discovery.rigs.length > 0
              ? "All detected local rigs are already configured."
              : "No local NINA, ASCOM Alpaca, or INDI servers or installations were found.",
      });
    } catch (cause) {
      setFeedback({ ok: false, text: cause instanceof Error ? cause.message : String(cause) });
    } finally {
      setBusy(false);
    }
  };

  const handleLoadProfiles = async () => {
    setBusy(true);
    try {
      const res = await client.profiles();
      setNinaProfiles(res.profiles);
      if (res.profiles.length === 0) {
        setFeedback({ ok: false, text: "No local NINA profile files found." });
      }
    } catch (cause) {
      setFeedback({ ok: false, text: cause instanceof Error ? cause.message : String(cause) });
    } finally {
      setBusy(false);
    }
  };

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
    const name = newName.trim() || (newProvider === "simulator" ? "Simulated Rig" : `${newProvider.toUpperCase()} Rig`);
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
        profileId: ninaProfileId.trim(),
        autoStart: ninaAutoStart,
      };
    } else if (newProvider === "simulator") {
      nextRig = { id, name, provider: "simulator", failPercent: 0 };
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
      setNinaProfileId("");
      await refreshConfig();
      await refreshStatus();
      setFeedback({ ok: true, text: `Added ${name} (${nextRig.provider.toUpperCase()}).` });
    } catch (cause) {
      setFeedback({ ok: false, text: cause instanceof Error ? cause.message : String(cause) });
    } finally {
      setBusy(false);
    }
  };

  const handleUpdateRig = async (next: RigConfig, makeDefault: boolean) => {
    setBusy(true);
    setFeedback(null);
    try {
      await client.patchConfig({
        rigs: rigs.map((rig) => (rig.id === next.id ? next : rig)),
        ...(makeDefault ? { defaultRigId: next.id } : {}),
      });
      await refreshConfig();
      await refreshStatus();
      setEditingRigId(null);
      setFeedback({ ok: true, text: `Updated ${next.name}.` });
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
          <View className="rounded-lg border border-border bg-muted/30 p-3 gap-2">
            <View className="flex-row flex-wrap items-center justify-between gap-2">
              <View className="min-w-0 flex-1">
                <Text className="text-sm font-semibold">Auto-Detect Local Rigs</Text>
                <Text className="text-xs text-muted-foreground">
                  Scan this host for NINA, ASCOM Alpaca, and INDI servers and add missing rigs automatically.
                </Text>
              </View>
              <Button size="sm" disabled={busy} onPress={() => void handleAutoSetup()}>
                <Search size={13} color="#18181b" />
                <Text>Scan & Auto-Add</Text>
              </Button>
            </View>

            {discoveryReport ? (
              <View className="gap-2 pt-1">
                {discoveryReport.nina.executables.length > 0 ? (
                  <View className="flex-row flex-wrap items-center gap-2">
                    <Text className="text-xs text-muted-foreground">NINA Advanced API:</Text>
                    <Badge
                      variant={discoveryReport.nina.pluginInstalled ? "success" : "warning"}
                    >
                      <Text>
                        {discoveryReport.nina.pluginInstalled ? "Plugin Installed" : "Plugin Missing"}
                      </Text>
                    </Badge>
                  </View>
                ) : null}
                {discoveryReport.warnings.map((warning) => (
                  <Alert key={warning} variant="warning">
                    <AlertDescription>{warning}</AlertDescription>
                  </Alert>
                ))}
                {discoveryReport.rigs.map((item) => (
                  <View
                    key={`${item.rig.provider}-${item.rig.id}`}
                    className="flex-row flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-background/60 px-2.5 py-2"
                  >
                    <View className="min-w-0 flex-1">
                      <Text className="text-xs font-medium">{item.rig.name}</Text>
                      <Text className="text-xs text-muted-foreground">{item.detail}</Text>
                    </View>
                    <View className="flex-row items-center gap-1.5">
                      <Badge variant={item.status === "online" ? "success" : "secondary"}>
                        <Text>{item.status === "online" ? "Online" : "Installed"}</Text>
                      </Badge>
                      <Badge variant="outline">
                        <Text>{item.alreadyConfigured ? "Configured" : "Added"}</Text>
                      </Badge>
                    </View>
                  </View>
                ))}
              </View>
            ) : null}
          </View>

          {rigs.length === 0 ? (
            <Text className="text-xs text-muted-foreground">
              No observatory rigs configured yet. Add one below.
            </Text>
          ) : (
            rigs.map((rig) =>
              editingRigId === rig.id ? (
                <RigEditForm
                  key={rig.id}
                  rig={rig}
                  isDefault={config?.defaultRigId === rig.id}
                  isEkos={status?.rigId === rig.id && status.control.state === "online" && status.control.driver === "Ekos"}
                  filters={status?.rigId === rig.id ? status.filters : undefined}
                  busy={busy}
                  onSave={(next, makeDefault) => void handleUpdateRig(next, makeDefault)}
                  onCancel={() => setEditingRigId(null)}
                />
              ) : (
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
                    {rig.provider === "simulator"
                      ? `Simulated · ${rig.failPercent}% of commands fail`
                      : rig.provider === "ascom"
                      ? rig.baseUrl
                      : `${rig.host}:${rig.port}`}
                  </Text>
                </View>
                <Button
                  variant="ghost"
                  size="icon"
                  disabled={busy}
                  onPress={() => setEditingRigId(rig.id)}
                >
                  <Pencil size={14} color="#a1a1aa" />
                </Button>
                {currentRigId !== rig.id ? <DeleteTelescopeButton rig={rig} disabled={busy} /> : null}
              </View>
              ),
            )
          )}

          <Separator className="my-1" />

          <Text className="text-sm font-semibold">Add Provider Rig</Text>
          <View className="flex-row gap-2">
            {(["nina", "ascom", "indi", "simulator"] as const).map((kind) => (
              <Button
                key={kind}
                variant={newProvider === kind ? "default" : "outline"}
                size="sm"
                onPress={() => setNewProvider(kind)}
              >
                <Text>{kind === "ascom" ? "ASCOM Alpaca" : kind === "simulator" ? "Simulator" : kind.toUpperCase()}</Text>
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
                <Label>NINA Executable Path (auto-detected)</Label>
                <View className="flex-row gap-2">
                  <Input
                    className="flex-1"
                    value={ninaExe}
                    editable={false}
                    placeholder="Use Detect to locate NINA.exe on this node"
                    autoCapitalize="none"
                  />
                  <Button variant="outline" size="sm" disabled={busy} onPress={() => void handleDetectNina()}>
                    <Text>Detect</Text>
                  </Button>
                  <Button variant="outline" size="sm" disabled={busy} onPress={() => void handleLoadProfiles()}>
                    <Text>Load Profiles</Text>
                  </Button>
                </View>
                <Text className="text-xs text-muted-foreground">
                  Custom executable paths are edited locally in config.json on the rig PC.
                </Text>
              </View>
              {ninaProfiles && ninaProfiles.length > 0 ? (
                <View className="gap-1.5">
                  <Label>Local NINA Profiles</Label>
                  <View className="flex-row flex-wrap gap-2">
                    {ninaProfiles.map((profile) => {
                      const selected = ninaProfileId === profile.id;
                      return (
                        <Button
                          key={profile.id}
                          variant={selected ? "default" : "outline"}
                          size="sm"
                          onPress={() => {
                            setNinaProfileId(profile.id);
                            if (newName.trim() === "") {
                              setNewName(profile.name);
                            }
                          }}
                        >
                          <Text>{profile.name}</Text>
                        </Button>
                      );
                    })}
                  </View>
                </View>
              ) : null}
              <View className="flex-row items-center justify-between">
                <Label>Auto-start NINA when local</Label>
                <Switch checked={ninaAutoStart} onCheckedChange={setNinaAutoStart} />
              </View>
            </View>
          ) : newProvider === "simulator" ? (
            <Text className="text-xs text-muted-foreground">
              A pretend rig inside the node, for trying the app without touching real equipment. Edit it afterwards to make some commands fail on purpose.
            </Text>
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

      {config ? <PierCameraSettingsCard /> : null}
    </View>
  );
}
