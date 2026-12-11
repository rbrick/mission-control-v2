import { fieldOfView, framingPrompt, type Framing } from "@discovery/protocol/framing";
import { rigSession, type ObservatorySequence } from "@discovery/protocol/settings";
import type {
  ObservatoryTargetCandidate,
  ObservatoryTargetKind,
  ObservatoryTargetSort,
  ObservatoryTargets,
} from "@discovery/protocol/targets";
import { Compass, Pencil, Play, Plus, Search, Square, Trash2, X } from "lucide-react-native";
import * as React from "react";
import { View } from "react-native";

import { Alert, AlertDescription } from "../../components/ui/alert";
import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../../components/ui/card";
import { Input } from "../../components/ui/input";
import { Text } from "../../components/ui/text";
import { useNode } from "../../state/nodeContext";
import { FramingView } from "../framing/FramingView";
import { SequenceEditor } from "../sequences/SequenceEditor";
import {
  emptySequenceDraft,
  sequenceToDraft,
  upsertObservatorySequence,
  type SequenceDraft,
} from "../sequences/sequenceDraft";
import { imageTargetPrompt, TargetGrid } from "./TargetGrid";

const KIND_GROUPS: ReadonlyArray<{
  readonly key: string;
  readonly label: string;
  readonly kinds: ReadonlyArray<ObservatoryTargetKind>;
}> = [
  { key: "all", label: "All", kinds: [] },
  { key: "emission", label: "Emission", kinds: ["emission", "nebula", "clusterNebula"] },
  { key: "galaxy", label: "Galaxies", kinds: ["galaxy"] },
  { key: "reflection", label: "Reflection", kinds: ["reflection"] },
  { key: "dark", label: "Dark", kinds: ["dark"] },
  { key: "planetary", label: "Planetary", kinds: ["planetary"] },
  { key: "cluster", label: "Clusters", kinds: ["openCluster", "globularCluster"] },
  { key: "snr", label: "Remnants", kinds: ["snr"] },
];

const SORT_OPTIONS: ReadonlyArray<{ readonly value: ObservatoryTargetSort; readonly label: string }> = [
  { value: "best", label: "Best" },
  { value: "altitude", label: "Altitude" },
  { value: "time", label: "Time up" },
  { value: "size", label: "Size" },
];

interface EditorState {
  readonly initial: SequenceDraft;
  readonly editing?: ObservatorySequence | undefined;
}

const errorText = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));

export function TargetsAndSequencesView({
  onAskAgent,
}: {
  readonly onAskAgent?: ((prompt: string) => void) | undefined;
}) {
  const { client, activeRigId, status, config, refreshStatus, refreshConfig } = useNode();

  const [query, setQuery] = React.useState("");
  const [submittedQuery, setSubmittedQuery] = React.useState("");
  const [kindGroup, setKindGroup] = React.useState("all");
  const [sort, setSort] = React.useState<ObservatoryTargetSort>("best");
  const [targetsData, setTargetsData] = React.useState<ObservatoryTargets | null>(null);
  const [targetsLoading, setTargetsLoading] = React.useState(false);
  const [targetsError, setTargetsError] = React.useState<string | null>(null);
  const [actionMessage, setActionMessage] = React.useState<{
    readonly ok: boolean;
    readonly text: string;
  } | null>(null);
  const [ekosQueue, setEkosQueue] = React.useState<{
    readonly rigId: string | undefined;
    readonly rows: readonly string[];
  } | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [framing, setFraming] = React.useState<Framing | null>(null);
  const [editor, setEditor] = React.useState<EditorState | null>(null);

  const kinds = KIND_GROUPS.find((group) => group.key === kindGroup)?.kinds ?? [];
  const kindsKey = kinds.join(",");

  const loadTargets = React.useCallback(async () => {
    if (!client) return;
    setTargetsLoading(true);
    try {
      const res = await client.targets(
        {
          query: submittedQuery.trim() || undefined,
          kinds: kindsKey ? (kindsKey.split(",") as ObservatoryTargetKind[]) : undefined,
          sort,
          minAltitudeDeg: 25,
          limit: 24,
        },
        activeRigId,
      );
      setTargetsData(res);
      setTargetsError(null);
    } catch (cause) {
      setTargetsData(null);
      setTargetsError(errorText(cause));
    } finally {
      setTargetsLoading(false);
    }
  }, [client, activeRigId, submittedQuery, kindsKey, sort]);

  React.useEffect(() => {
    void loadTargets();
  }, [loadTargets]);

  // Pick up sequences created or edited by the assistant or another client.
  React.useEffect(() => {
    void refreshConfig();
  }, [refreshConfig, activeRigId]);

  const online = status?.control.state === "online";
  const isEkos = status?.control.state === "online" && status.control.driver === "Ekos";
  const canSequence = Boolean(status?.capabilities?.sequencing);
  const optics = status?.optics;
  const fallbackFov = targetsData?.fov;
  const fov = React.useMemo(
    () => (optics ? fieldOfView(optics) : fallbackFov),
    [optics, fallbackFov],
  );
  const allSequences = config?.sequences ?? [];
  const session = rigSession(
    config?.rigs.find((rig) => rig.id === (activeRigId ?? config.defaultRigId)) ?? config?.rigs[0],
  );
  const rigFilters =
    status?.filters && status.filters.length > 0 ? status.filters : (session.knownFilters ?? []);
  const savedSequences = allSequences.filter(
    (seq) => seq.rigId === undefined || activeRigId === undefined || seq.rigId === activeRigId,
  );

  const run = React.useCallback(async (action: () => Promise<string>) => {
    if (!client || busy) return;
    setBusy(true);
    setActionMessage(null);
    setEkosQueue(null);
    try {
      setActionMessage({ ok: true, text: await action() });
      await refreshStatus();
    } catch (cause) {
      setActionMessage({ ok: false, text: errorText(cause) });
    } finally {
      setBusy(false);
    }
  }, [client, busy, refreshStatus]);

  const slew = React.useCallback(
    (target: { readonly name: string; readonly raDeg: number; readonly decDeg: number }, center: boolean) =>
      run(async () => {
        const res = await client!.mountCommand(
          { action: "slew", target, center },
          activeRigId,
        );
        return res.result || `Slewing to ${target.name}.`;
      }),
    [client, activeRigId, run],
  );

  const sequenceCommand = (
    cmd: { readonly action: "load"; readonly name: string } | { readonly action: "start" | "stop" },
    successText: string,
  ) =>
    run(async () => {
      const res = await client!.sequenceCommand(cmd, activeRigId);
      if (!res.ok) throw new Error(res.detail);
      return successText;
    });

  const inspectEkosQueue = () =>
    run(async () => {
      const { sequence } = await client!.readSequence(activeRigId);
      const scheduler = Array.isArray(sequence);
      const jobs = scheduler ? sequence
        : sequence && typeof sequence === "object" && "jobs" in sequence
          ? sequence.jobs : undefined;
      if (!Array.isArray(jobs)) throw new Error("Ekos returned an invalid queue.");
      const rows = jobs.map((job, index) => {
        if (scheduler) return [job.name ?? `Job ${index + 1}`, job.state].filter(Boolean).join(" ? ");
        return [job.filter, `${job.captured}/${job.count} ? ${job.exposureSec}s`, job.state]
          .filter(Boolean).join(" ? ");
      });
      setEkosQueue({ rigId: activeRigId, rows });
      return rows.length ? "Ekos queue read." : "The Ekos queue is empty.";
    });

  const frameTarget = React.useCallback((target: ObservatoryTargetCandidate) => {
    setFraming({
      targetName: target.name ? `${target.id} (${target.name})` : target.id,
      raDeg: target.raDeg,
      decDeg: target.decDeg,
      positionAngleDeg: 0,
    });
    setEditor(null);
  }, []);

  const handleImageTarget = React.useMemo(
    () => (onAskAgent ? (target: ObservatoryTargetCandidate) => onAskAgent(imageTargetPrompt(target)) : undefined),
    [onAskAgent],
  );

  const handleSlewTarget = React.useCallback(
    (target: ObservatoryTargetCandidate) =>
      void slew(
        {
          name: target.name ? `${target.id} (${target.name})` : target.id,
          raDeg: target.raDeg,
          decDeg: target.decDeg,
        },
        false,
      ),
    [slew],
  );

  const openEditor = (sequence?: ObservatorySequence, from?: Framing) => {
    const base = sequence
      ? sequenceToDraft(sequence)
      : emptySequenceDraft(rigFilters[0], session.exposureSec);
    const initial = from
      ? {
          ...base,
          name: base.name || (from.targetName ?? ""),
          targetName: from.targetName ?? base.targetName,
          raDeg: from.raDeg.toFixed(5),
          decDeg: from.decDeg.toFixed(5),
          positionAngleDeg: String(Math.round(from.positionAngleDeg)),
        }
      : base;
    setEditor({ initial, editing: sequence });
    setFraming(null);
  };

  const saveSequence = async (parsed: ObservatorySequence, load: boolean) => {
    if (!client) return;
    const rigId = editor?.editing ? editor.editing.rigId : activeRigId;
    const sequence = rigId ? { ...parsed, rigId } : parsed;
    await client.patchConfig({
      sequences: upsertObservatorySequence(allSequences, sequence, editor?.editing?.name),
    });
    if (load) await client.loadSequence(sequence, { rigId: activeRigId, save: false });
    await refreshConfig();
    setEditor(null);
    setActionMessage({
      ok: true,
      text: load ? `Saved and loaded ${sequence.name}.` : `Saved ${sequence.name}.`,
    });
    if (load) await refreshStatus();
  };

  const deleteSequence = (name: string) =>
    run(async () => {
      await client!.patchConfig({ sequences: allSequences.filter((seq) => seq.name !== name) });
      await refreshConfig();
      return `Deleted ${name}.`;
    });

  return (
    <View className="gap-4">
      {actionMessage ? (
        <Alert variant={actionMessage.ok ? "default" : "destructive"}>
          <AlertDescription>{actionMessage.text}</AlertDescription>
        </Alert>
      ) : null}

      {editor ? (
        <SequenceEditor
          // A new key resets the editor's draft when a different sequence is opened.
          key={editor.editing?.name ?? `new-${editor.initial.raDeg}`}
          initial={editor.initial}
          editingName={editor.editing?.name}
          existingNames={allSequences.map((seq) => seq.name)}
          filters={rigFilters}
          session={session}
          canLoad={canSequence && online}
          onSave={saveSequence}
          onCancel={() => setEditor(null)}
        />
      ) : null}

      {framing ? (
        <Card>
          <CardHeader className="flex-row items-center justify-between gap-2 pb-3">
            <View className="flex-1">
              <CardTitle>{`Frame ${framing.targetName ?? "target"}`}</CardTitle>
              <CardDescription>
                Drag the sensor outline to move the center and rotate it to set the angle.
              </CardDescription>
            </View>
            <Button variant="ghost" size="icon" onPress={() => setFraming(null)}>
              <X size={14} color="#a1a1aa" />
            </Button>
          </CardHeader>
          <CardContent className="gap-3">
            <FramingView value={framing} onChange={setFraming} />
            <View className="flex-row flex-wrap gap-2">
              <Button
                disabled={busy || !online}
                onPress={() =>
                  void slew(
                    {
                      name: framing.targetName ?? "Framed target",
                      raDeg: framing.raDeg,
                      decDeg: framing.decDeg,
                    },
                    true,
                  )
                }
              >
                <Text>Slew & center here</Text>
              </Button>
              <Button variant="outline" onPress={() => openEditor(undefined, framing)}>
                <Plus size={13} color="#a1a1aa" />
                <Text>New sequence</Text>
              </Button>
              {onAskAgent ? (
                <Button
                  variant="ghost"
                  onPress={() =>
                    onAskAgent(
                      `${framingPrompt(
                        framing,
                        fov ? `${fov.widthDeg.toFixed(2)}° × ${fov.heightDeg.toFixed(2)}°` : undefined,
                      )} Plan tonight's imaging with this framing.`,
                    )
                  }
                >
                  <Text>Ask agent to plan</Text>
                </Button>
              ) : null}
            </View>
          </CardContent>
        </Card>
      ) : null}

      <Card>
        <CardHeader className="flex-row flex-wrap items-center justify-between gap-2 pb-3">
          <View className="flex-1">
            <CardTitle>Sequences</CardTitle>
            <CardDescription>
              {status?.sequence?.loadedName
                ? `Loaded: ${status.sequence.loadedName}${status.sequence.running ? " · running" : ""}`
                : canSequence
                  ? "Create, load, and run imaging sequences"
                  : "Sequences are saved here; running them needs a sequencer such as NINA or Ekos"}
            </CardDescription>
          </View>
          <View className="flex-row flex-wrap gap-2">
            <Button variant="outline" size="sm" onPress={() => openEditor()}>
              <Plus size={13} color="#a1a1aa" />
              <Text>New</Text>
            </Button>
            {isEkos ? (
              <Button variant="outline" size="sm" disabled={busy} onPress={() => void inspectEkosQueue()}>
                <Text>Read Ekos queue</Text>
              </Button>
            ) : null}
            {canSequence ? (
              <>
                <Button
                  size="sm"
                  disabled={busy || !online || status?.sequence?.running}
                  onPress={() => void sequenceCommand({ action: "start" }, "Sequence started.")}
                >
                  <Play size={13} color="#18181b" />
                  <Text>Start</Text>
                </Button>
                <Button
                  variant="destructive"
                  size="sm"
                  disabled={busy || !online || !status?.sequence?.running}
                  onPress={() => void sequenceCommand({ action: "stop" }, "Sequence stopped.")}
                >
                  <Square size={13} color="#fafafa" />
                  <Text>Stop</Text>
                </Button>
              </>
            ) : null}
          </View>
        </CardHeader>
        <CardContent className="gap-2">
          {isEkos && ekosQueue && ekosQueue.rigId === activeRigId ? ekosQueue.rows.map((row, index) => (
            <Text key={index} className="text-sm">{row}</Text>
          )) : null}
          {savedSequences.length === 0 ? (
            <Text className="text-xs text-muted-foreground">
              No saved sequences yet. Frame a target below or press New.
            </Text>
          ) : (
            savedSequences.map((seq) => {
              const isLoaded = status?.sequence?.loadedName === seq.name;
              return (
                <View
                  key={seq.name}
                  className="flex-row flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted/30 p-3"
                >
                  <View className="min-w-40 flex-1">
                    <Text className="text-sm font-medium" numberOfLines={1}>
                      {seq.name}
                    </Text>
                    <Text className="text-xs text-muted-foreground" numberOfLines={1}>
                      {`${seq.target.name} · ${seq.exposures
                        .map((e) => `${e.filter ?? ""} ${e.count}×${e.exposureSec}s`.trim())
                        .join(" · ")}`}
                    </Text>
                  </View>
                  <View className="flex-row gap-1">
                    <Button variant="ghost" size="icon" onPress={() => openEditor(seq)}>
                      <Pencil size={13} color="#a1a1aa" />
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon"
                      disabled={busy || isLoaded}
                      onPress={() => void deleteSequence(seq.name)}
                    >
                      <Trash2 size={13} color="#a1a1aa" />
                    </Button>
                    {canSequence ? (
                      <Button
                        variant={isLoaded ? "default" : "outline"}
                        size="sm"
                        disabled={busy || !online}
                        onPress={() =>
                          void run(async () => {
                            await client!.loadSequence(seq, { rigId: activeRigId, save: false });
                            return `Loaded ${seq.name}.`;
                          })
                        }
                      >
                        <Text>{isLoaded ? "Loaded" : "Load"}</Text>
                      </Button>
                    ) : null}
                  </View>
                </View>
              );
            })
          )}
        </CardContent>
      </Card>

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
            {fov
              ? `Previews at your field of ${fov.widthDeg.toFixed(2)}° × ${fov.heightDeg.toFixed(2)}°, above 25°.`
              : "Deep-sky targets above 25° from your rig's site."}
          </CardDescription>
        </CardHeader>
        <CardContent className="gap-3">
          <View className="flex-row items-center gap-2">
            <View className="flex-1 flex-row items-center gap-2">
              <Search size={15} color="#a1a1aa" />
              <Input
                value={query}
                onChangeText={setQuery}
                onSubmitEditing={() => setSubmittedQuery(query)}
                placeholder="Search catalog (M42, NGC 7000, Orion...)"
                className="flex-1"
              />
            </View>
            <Button
              variant="outline"
              size="sm"
              disabled={targetsLoading}
              onPress={() =>
                query === submittedQuery ? void loadTargets() : setSubmittedQuery(query)
              }
            >
              <Text>{targetsLoading ? "Loading..." : "Search"}</Text>
            </Button>
          </View>

          <View className="flex-row flex-wrap items-center gap-1.5">
            {KIND_GROUPS.map((group) => (
              <Button
                key={group.key}
                variant={kindGroup === group.key ? "default" : "outline"}
                size="sm"
                onPress={() => setKindGroup(group.key)}
              >
                <Text>{group.label}</Text>
              </Button>
            ))}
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

          {targetsError || targetsData?.problem ? (
            <Alert variant="warning">
              <AlertDescription>{targetsError ?? targetsData?.problem}</AlertDescription>
            </Alert>
          ) : targetsData && targetsData.targets.length === 0 ? (
            <Text className="text-xs text-muted-foreground">No matching targets found.</Text>
          ) : (
            <TargetGrid
              targets={targetsData?.targets ?? []}
              fov={fov}
              busy={busy}
              canSlew={online}
              onFrame={frameTarget}
              onImage={handleImageTarget}
              onSlew={handleSlewTarget}
            />
          )}
        </CardContent>
      </Card>
    </View>
  );
}
