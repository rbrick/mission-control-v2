import type {
  ObservatoryTargetKind,
  ObservatoryTargetSort,
  ObservatoryTargets,
} from "@mission-control/protocol/targets";
import { Compass, Play, Search, Square } from "lucide-react-native";
import * as React from "react";
import { View } from "react-native";

import { Alert, AlertDescription } from "../../components/ui/alert";
import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../../components/ui/card";
import { Input } from "../../components/ui/input";
import { Text } from "../../components/ui/text";
import { useNode } from "../../state/nodeContext";

const KIND_OPTIONS: ReadonlyArray<{ readonly value: ObservatoryTargetKind; readonly label: string }> = [
  { value: "emission", label: "Emission" },
  { value: "galaxy", label: "Galaxy" },
  { value: "openCluster", label: "Cluster" },
  { value: "planetary", label: "Planetary" },
  { value: "snr", label: "SNR" },
];

const SORT_OPTIONS: ReadonlyArray<{ readonly value: ObservatoryTargetSort; readonly label: string }> = [
  { value: "best", label: "Best" },
  { value: "altitude", label: "Altitude" },
  { value: "time", label: "Time up" },
  { value: "size", label: "Size" },
];

export function TargetsAndSequencesView() {
  const { client, activeRigId, status, config, refreshStatus } = useNode();

  const [query, setQuery] = React.useState("");
  const [selectedKinds, setSelectedKinds] = React.useState<ReadonlyArray<ObservatoryTargetKind>>([]);
  const [sort, setSort] = React.useState<ObservatoryTargetSort>("best");
  const [targetsData, setTargetsData] = React.useState<ObservatoryTargets | null>(null);
  const [targetsLoading, setTargetsLoading] = React.useState(false);
  const [actionMessage, setActionMessage] = React.useState<{
    readonly ok: boolean;
    readonly text: string;
  } | null>(null);
  const [busy, setBusy] = React.useState(false);

  const loadTargets = React.useCallback(async () => {
    if (!client) return;
    setTargetsLoading(true);
    try {
      const res = await client.targets(
        {
          query: query.trim() || undefined,
          kinds: selectedKinds.length > 0 ? selectedKinds : undefined,
          sort,
          minAltitudeDeg: 25,
          limit: 24,
        },
        activeRigId,
      );
      setTargetsData(res);
    } catch (cause) {
      setActionMessage({
        ok: false,
        text: cause instanceof Error ? cause.message : String(cause),
      });
    } finally {
      setTargetsLoading(false);
    }
  }, [client, activeRigId, query, selectedKinds, sort]);

  React.useEffect(() => {
    void loadTargets();
  }, [loadTargets]);

  const slewToTarget = async (target: {
    readonly id: string;
    readonly name?: string | undefined;
    readonly raDeg: number;
    readonly decDeg: number;
  }) => {
    if (!client || busy) return;
    setBusy(true);
    setActionMessage(null);
    try {
      const displayName = target.name ? `${target.id} (${target.name})` : target.id;
      const res = await client.mountCommand(
        {
          action: "slew",
          target: { name: displayName, raDeg: target.raDeg, decDeg: target.decDeg },
          center: false,
        },
        activeRigId,
      );
      setActionMessage({ ok: true, text: res.result || `Slewing to ${displayName}.` });
      await refreshStatus();
    } catch (cause) {
      setActionMessage({
        ok: false,
        text: cause instanceof Error ? cause.message : String(cause),
      });
    } finally {
      setBusy(false);
    }
  };

  const runSequenceCmd = async (
    cmd: { readonly action: "load"; readonly name: string } | { readonly action: "start" | "stop" },
    successText: string,
  ) => {
    if (!client || busy) return;
    setBusy(true);
    setActionMessage(null);
    try {
      const res = await client.sequenceCommand(cmd, activeRigId);
      setActionMessage(
        res.ok ? { ok: true, text: successText } : { ok: false, text: res.detail },
      );
      await refreshStatus();
    } catch (cause) {
      setActionMessage({
        ok: false,
        text: cause instanceof Error ? cause.message : String(cause),
      });
    } finally {
      setBusy(false);
    }
  };

  const canSequence = Boolean(status?.capabilities?.sequencing);
  const savedSequences = (config?.sequences ?? []).filter(
    (seq) => seq.rigId === undefined || activeRigId === undefined || seq.rigId === activeRigId,
  );

  return (
    <View className="gap-4">
      {actionMessage ? (
        <Alert variant={actionMessage.ok ? "default" : "destructive"}>
          <AlertDescription>{actionMessage.text}</AlertDescription>
        </Alert>
      ) : null}

      {canSequence || savedSequences.length > 0 ? (
        <Card>
          <CardHeader className="flex-row flex-wrap items-center justify-between gap-2 pb-3">
            <View>
              <CardTitle>Sequences</CardTitle>
              <CardDescription>
                {status?.sequence?.loadedName
                  ? `Loaded: ${status.sequence.loadedName}`
                  : canSequence
                    ? "Load and run saved imaging sequences"
                    : "Sequencing requires a sequencer-capable provider such as NINA"}
              </CardDescription>
            </View>
            {canSequence ? (
              <View className="flex-row gap-2">
                <Button
                  size="sm"
                  disabled={busy || status?.control.state !== "online" || status?.sequence?.running}
                  onPress={() => void runSequenceCmd({ action: "start" }, "Sequence started.")}
                >
                  <Play size={13} color="#18181b" />
                  <Text>Start</Text>
                </Button>
                <Button
                  variant="destructive"
                  size="sm"
                  disabled={busy || status?.control.state !== "online" || !status?.sequence?.running}
                  onPress={() => void runSequenceCmd({ action: "stop" }, "Sequence stopped.")}
                >
                  <Square size={13} color="#fafafa" />
                  <Text>Stop</Text>
                </Button>
              </View>
            ) : null}
          </CardHeader>
          <CardContent className="gap-2">
            {savedSequences.length === 0 ? (
              <Text className="text-xs text-muted-foreground">
                No saved sequences on this node yet. Agents connected via MCP or NINA API calls can
                save sequences here.
              </Text>
            ) : (
              savedSequences.map((seq) => {
                const isLoaded = status?.sequence?.loadedName === seq.name;
                return (
                  <View
                    key={seq.name}
                    className="flex-row items-center justify-between gap-2 rounded-lg border border-border bg-muted/30 p-3"
                  >
                    <View className="min-w-0 flex-1">
                      <Text className="text-sm font-medium" numberOfLines={1}>
                        {seq.name}
                      </Text>
                      <Text className="text-xs text-muted-foreground" numberOfLines={1}>
                        {`${seq.target.name} · ${seq.exposures
                          .map((e) => `${e.filter ?? ""} ${e.count}x${e.exposureSec}s`.trim())
                          .join(" · ")}`}
                      </Text>
                    </View>
                    {canSequence ? (
                      <Button
                        variant={isLoaded ? "default" : "outline"}
                        size="sm"
                        disabled={busy || status?.control.state !== "online"}
                        onPress={() =>
                          void runSequenceCmd(
                            { action: "load", name: seq.name },
                            `Loaded ${seq.name}.`,
                          )
                        }
                      >
                        <Text>{isLoaded ? "Loaded" : "Load"}</Text>
                      </Button>
                    ) : null}
                  </View>
                );
              })
            )}
          </CardContent>
        </Card>
      ) : null}

      <Card>
        <CardHeader className="pb-3">
          <View className="flex-row items-center justify-between gap-2">
            <View className="flex-row items-center gap-2">
              <Compass size={16} color="#a1a1aa" />
              <CardTitle>Tonight&apos;s Targets</CardTitle>
            </View>
            {targetsData ? (
              <Badge variant="secondary">
                <Text>{`Moon ${Math.round(targetsData.moon.illumination * 100)}%`}</Text>
              </Badge>
            ) : null}
          </View>
          <CardDescription>
            Deep-sky targets visible above 25° from your active rig&apos;s site and FOV.
          </CardDescription>
        </CardHeader>
        <CardContent className="gap-3">
          <View className="flex-row items-center gap-2">
            <View className="flex-1 flex-row items-center gap-2">
              <Search size={15} color="#a1a1aa" />
              <Input
                value={query}
                onChangeText={setQuery}
                placeholder="Search catalog (M42, NGC 7000, Orion...)"
                className="flex-1"
              />
            </View>
            <Button variant="outline" size="sm" disabled={targetsLoading} onPress={() => void loadTargets()}>
              <Text>{targetsLoading ? "Loading..." : "Search"}</Text>
            </Button>
          </View>

          <View className="flex-row flex-wrap items-center gap-1.5">
            {KIND_OPTIONS.map((opt) => {
              const selected = selectedKinds.includes(opt.value);
              return (
                <Button
                  key={opt.value}
                  variant={selected ? "default" : "outline"}
                  size="sm"
                  onPress={() =>
                    setSelectedKinds((prev) =>
                      prev.includes(opt.value)
                        ? prev.filter((item) => item !== opt.value)
                        : [...prev, opt.value],
                    )
                  }
                >
                  <Text>{opt.label}</Text>
                </Button>
              );
            })}
            <View className="ml-auto flex-row gap-1.5">
              {SORT_OPTIONS.map((opt) => (
                <Button
                  key={opt.value}
                  variant={sort === opt.value ? "secondary" : "ghost"}
                  size="sm"
                  onPress={() => setSort(opt.value)}
                >
                  <Text>{opt.label}</Text>
                </Button>
              ))}
            </View>
          </View>

          {targetsData?.problem ? (
            <Alert variant="warning">
              <AlertDescription>{targetsData.problem}</AlertDescription>
            </Alert>
          ) : targetsData && targetsData.targets.length === 0 ? (
            <Text className="text-xs text-muted-foreground">No matching targets found.</Text>
          ) : (
            <View className="gap-2">
              {(targetsData?.targets ?? []).map((target) => (
                <View
                  key={target.id}
                  className="flex-row items-center justify-between gap-2 rounded-lg border border-border bg-muted/30 p-3"
                >
                  <View className="min-w-0 flex-1">
                    <View className="flex-row items-center gap-2">
                      <Text className="text-sm font-semibold">
                        {target.name ? `${target.id} · ${target.name}` : target.id}
                      </Text>
                      <Badge variant="outline">
                        <Text>{target.kind}</Text>
                      </Badge>
                    </View>
                    <Text className="mt-0.5 text-xs text-muted-foreground">
                      {`Alt ${target.altitudeDeg.toFixed(0)}° · ${Math.round(target.minutesUp)}m up · Moon ${Math.round(target.moonSeparationDeg)}° · ${target.majorArcmin.toFixed(0)}'`}
                      {target.fill !== undefined ? ` · ${(target.fill * 100).toFixed(0)}% frame` : ""}
                    </Text>
                  </View>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={busy || status?.control.state !== "online"}
                    onPress={() => void slewToTarget(target)}
                  >
                    <Text>Slew</Text>
                  </Button>
                </View>
              ))}
            </View>
          )}
        </CardContent>
      </Card>
    </View>
  );
}
