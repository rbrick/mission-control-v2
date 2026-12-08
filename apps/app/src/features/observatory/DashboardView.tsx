import { Play, RefreshCw, ShieldAlert, ShieldCheck, Sparkles, Telescope } from "lucide-react-native";
import * as React from "react";
import { ScrollView, useWindowDimensions, View } from "react-native";

import { Alert, AlertDescription, AlertTitle } from "../../components/ui/alert";
import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../../components/ui/card";
import { Text } from "../../components/ui/text";
import { useNode } from "../../state/nodeContext";
import { FrameHistoryCard } from "./FrameHistoryCard";
import { GuideGraphCard } from "./GuideGraphCard";
import { ManualControlsCard } from "./ManualControlsCard";
import { PierCameraCard } from "./PierCameraCard";

export function DashboardView({
  onOpenProviders,
}: {
  readonly onOpenProviders: () => void;
}) {
  const { width } = useWindowDimensions();
  const isWide = width >= 960;
  const {
    client,
    activeRigId,
    setActiveRigId,
    status,
    statusLoading,
    statusError,
    refreshConfig,
    refreshStatus,
  } = useNode();

  const [startingNina, setStartingNina] = React.useState(false);
  const [startError, setStartError] = React.useState<string | null>(null);
  const [profiles, setProfiles] = React.useState<ReadonlyArray<{
    readonly id: string;
    readonly name: string;
  }> | null>(null);
  const [autoSetupBusy, setAutoSetupBusy] = React.useState(false);
  const [autoSetupMessage, setAutoSetupMessage] = React.useState<string | null>(null);
  const [autoSetupWarnings, setAutoSetupWarnings] = React.useState<ReadonlyArray<string>>([]);

  const handleAutoDetect = async () => {
    if (!client || autoSetupBusy) return;
    setAutoSetupBusy(true);
    setAutoSetupMessage(null);
    setAutoSetupWarnings([]);
    try {
      const res = await client.autoSetup();
      setAutoSetupWarnings(res.discovery.warnings);
      await refreshConfig();
      await refreshStatus();
      if (res.added.length === 0) {
        setAutoSetupMessage(
          "No local NINA, ASCOM Alpaca, or INDI observatory software was detected. Start NINA/Alpaca/INDI or add a rig manually.",
        );
      }
    } catch (cause) {
      setAutoSetupMessage(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setAutoSetupBusy(false);
    }
  };

  const startNina = async (profileId?: string) => {
    if (!client || startingNina) return;
    setStartingNina(true);
    setStartError(null);
    setProfiles(null);
    try {
      const res = await client.sequenceCommand(
        { action: "launch", ...(profileId ? { profileId } : {}) },
        activeRigId,
      );
      if (!res.ok) setStartError(res.detail);
      await refreshStatus();
    } catch (cause) {
      setStartError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setStartingNina(false);
    }
  };

  const loadProfiles = async () => {
    if (!client) return;
    try {
      const res = await client.profiles(activeRigId);
      setProfiles(res.profiles);
    } catch {
      setProfiles([]);
    }
  };

  const rigs = status?.rigs ?? [];
  const devices = status?.devices ?? [];
  const connectedCount = devices.filter((d) => d.connected).length;
  const namedDevices = devices.filter((d) => d.connected || d.name !== "");

  if (status?.control.state === "notConfigured") {
    return (
      <Card>
        <CardHeader>
          <CardTitle>No observatory rigs configured</CardTitle>
          <CardDescription>
            Add a NINA, ASCOM Alpaca, or INDI provider to start monitoring and controlling your
            telescope rig.
          </CardDescription>
        </CardHeader>
        <CardContent className="gap-3">
          <View className="flex-row flex-wrap gap-2">
            <Button disabled={autoSetupBusy} onPress={() => void handleAutoDetect()}>
              <Sparkles size={14} color="#18181b" />
              <Text>{autoSetupBusy ? "Scanning..." : "Auto-Detect Observatory"}</Text>
            </Button>
            <Button variant="outline" disabled={autoSetupBusy} onPress={onOpenProviders}>
              <Text>Configure Manually</Text>
            </Button>
          </View>
          {autoSetupMessage ? (
            <Alert variant="warning">
              <AlertDescription>{autoSetupMessage}</AlertDescription>
            </Alert>
          ) : null}
          {autoSetupWarnings.map((warning) => (
            <Alert key={warning} variant="warning">
              <AlertDescription>{warning}</AlertDescription>
            </Alert>
          ))}
        </CardContent>
      </Card>
    );
  }

  return (
    <View className="gap-4">
      {rigs.length > 1 ? (
        <ScrollView horizontal showsHorizontalScrollIndicator={false}>
          <View className="flex-row items-center gap-2">
            {rigs.map((rig) => {
              const selected = rig.id === (activeRigId ?? status?.rigId);
              return (
                <Button
                  key={rig.id}
                  variant={selected ? "default" : "outline"}
                  size="sm"
                  onPress={() => {
                    setStartError(null);
                    setProfiles(null);
                    setActiveRigId(rig.id);
                  }}
                >
                  <Text>{`${rig.name} (${rig.provider.toUpperCase()})`}</Text>
                </Button>
              );
            })}
          </View>
        </ScrollView>
      ) : null}

      <Card>
        <CardHeader className="flex-row flex-wrap items-center justify-between gap-2 pb-3">
          <View className="flex-row items-center gap-2.5">
            <Telescope size={18} color="#fafafa" />
            <View>
              <View className="flex-row items-center gap-2">
                <CardTitle>{status?.rigName ?? "Observatory Rig"}</CardTitle>
                {status?.provider ? (
                  <Badge variant="outline">
                    <Text>{status.provider.toUpperCase()}</Text>
                  </Badge>
                ) : null}
                <Badge
                  variant={
                    statusError
                      ? "destructive"
                      : status?.control.state === "online"
                        ? "success"
                        : "warning"
                  }
                >
                  <Text>
                    {statusError
                      ? "Error"
                      : status?.control.state === "online"
                        ? "Online"
                        : "Offline"}
                  </Text>
                </Badge>
              </View>
              {status?.control.state === "online" ? (
                <CardDescription>
                  {`${status.control.driver} · ${connectedCount}/${namedDevices.length || devices.length} devices connected`}
                </CardDescription>
              ) : null}
            </View>
          </View>

          <View className="flex-row items-center gap-2">
            {status?.safe !== undefined ? (
              <Badge variant={status.safe ? "success" : "destructive"} className="gap-1">
                {status.safe ? (
                  <ShieldCheck size={12} color="#22c55e" />
                ) : (
                  <ShieldAlert size={12} color="#fafafa" />
                )}
                <Text>{status.safe ? "Safe" : "Unsafe"}</Text>
              </Badge>
            ) : null}
            <Button
              variant="outline"
              size="sm"
              disabled={statusLoading}
              onPress={() => void refreshStatus()}
            >
              <RefreshCw size={13} color="#fafafa" />
              <Text>Refresh</Text>
            </Button>
          </View>
        </CardHeader>

        <CardContent className="gap-3">
          {statusError && !status ? (
            <Alert variant="destructive">
              <AlertTitle>Unable to query node</AlertTitle>
              <AlertDescription>{statusError}</AlertDescription>
            </Alert>
          ) : status?.control.state === "offline" ? (
            <View className="gap-3">
              <Alert variant="warning">
                <AlertDescription>{startError ?? status.control.detail}</AlertDescription>
              </Alert>
              {status.provider === "nina" ? (
                <View className="gap-2">
                  <View className="flex-row flex-wrap gap-2">
                    <Button size="sm" disabled={startingNina} onPress={() => void startNina()}>
                      <Play size={13} color="#18181b" />
                      <Text>{startingNina ? "Starting NINA..." : "Start NINA"}</Text>
                    </Button>
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={startingNina}
                      onPress={() => void loadProfiles()}
                    >
                      <Text>Choose Profile</Text>
                    </Button>
                  </View>
                  {profiles !== null ? (
                    <View className="flex-row flex-wrap gap-2 rounded-lg border border-border bg-muted/40 p-2.5">
                      {profiles.length === 0 ? (
                        <Text className="text-xs text-muted-foreground">
                          No local NINA profiles found.
                        </Text>
                      ) : (
                        profiles.map((p) => (
                          <Button
                            key={p.id}
                            variant="secondary"
                            size="sm"
                            onPress={() => void startNina(p.id)}
                          >
                            <Text>{p.name}</Text>
                          </Button>
                        ))
                      )}
                    </View>
                  ) : null}
                </View>
              ) : null}
            </View>
          ) : status?.control.state === "online" ? (
            <View className="flex-row flex-wrap gap-3">
              {status.mount ? (
                <View className="min-w-[180px] flex-1 rounded-lg border border-border bg-muted/30 p-3">
                  <Text className="text-xs font-medium text-muted-foreground">Mount</Text>
                  <Text className="mt-1 text-sm font-semibold">
                    {status.mount.parked
                      ? "Parked"
                      : status.mount.slewing
                        ? "Slewing"
                        : status.mount.tracking
                          ? "Tracking"
                          : "Idle"}
                  </Text>
                  <Text className="mt-0.5 text-xs text-muted-foreground">
                    {`Alt ${status.mount.altitudeDeg.toFixed(1)}° · Az ${status.mount.azimuthDeg.toFixed(1)}°`}
                  </Text>
                </View>
              ) : null}

              {status.camera ? (
                <View className="min-w-[180px] flex-1 rounded-lg border border-border bg-muted/30 p-3">
                  <Text className="text-xs font-medium text-muted-foreground">Camera</Text>
                  <Text className="mt-1 text-sm font-semibold">
                    {status.camera.exposing ? "Exposing" : "Idle"}
                  </Text>
                  <Text className="mt-0.5 text-xs text-muted-foreground">
                    {status.camera.temperatureC !== undefined
                      ? `${status.camera.temperatureC.toFixed(1)}°C${
                          status.camera.coolerOn ? " (Cooler On)" : ""
                        }`
                      : "Temperature unavailable"}
                  </Text>
                </View>
              ) : null}

              {status.sequence ? (
                <View className="min-w-[200px] flex-1 rounded-lg border border-border bg-muted/30 p-3">
                  <Text className="text-xs font-medium text-muted-foreground">Sequence</Text>
                  <Text className="mt-1 text-sm font-semibold" numberOfLines={1}>
                    {status.sequence.running
                      ? status.sequence.runningPath.slice(1).join(" › ") || "Running"
                      : status.sequence.loadedName || "Idle"}
                  </Text>
                  <Text className="mt-0.5 text-xs text-muted-foreground">
                    {status.sequence.running ? "Active" : "Standby"}
                  </Text>
                </View>
              ) : null}
            </View>
          ) : null}
        </CardContent>
      </Card>

      <View className={isWide ? "flex-row items-start gap-4" : "gap-4"}>
        <View className={isWide ? "flex-1 gap-4" : "gap-4"}>
          {status ? <ManualControlsCard status={status} /> : null}
          <GuideGraphCard />
        </View>
        <View className={isWide ? "flex-1 gap-4" : "gap-4"}>
          {status ? <PierCameraCard pierCamera={status.pierCamera} /> : null}
          {status?.recentImages && status.recentImages.length > 0 ? (
            <FrameHistoryCard images={status.recentImages} />
          ) : null}
        </View>
      </View>
    </View>
  );
}
