import { ChevronRight, Pencil } from "lucide-react-native";
import * as React from "react";
import { Pressable, View } from "react-native";

import { StatusPill } from "../../components/StatusPill";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { Switch } from "../../components/ui/switch";
import { Text } from "../../components/ui/text";
import { nodeLabel } from "../../lib/fleet";
import { rigActivity } from "../../lib/rigStatus";
import { cn } from "../../lib/utils";
import { useNode } from "../../state/nodeContext";
import { FrameHistoryCard } from "../observatory/FrameHistoryCard";
import { GuideGraphCard } from "../observatory/GuideGraphCard";
import { PierCameraCard } from "../observatory/PierCameraCard";
import { ProvidersSettingsView } from "../providers/ProvidersSettingsView";
import { DeleteTelescopeButton } from "../providers/DeleteTelescopeButton";
import { RigSessionCard } from "../providers/RigSessionCard";
import { TargetsAndSequencesView } from "../targets/TargetsAndSequencesView";
import { EquipmentCard } from "./EquipmentCard";
import { LiveFrameCard } from "./LiveFrameCard";
import { RigSetupCard } from "./RigSetupCard";

export type RigTab = "live" | "plan" | "frames" | "settings";
const TABS: ReadonlyArray<{ id: RigTab; label: string }> = [
  { id: "live", label: "Live" },
  { id: "plan", label: "Plan" },
  { id: "frames", label: "Frames" },
  { id: "settings", label: "Settings" },
];

const message = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));

/** The rig's name; tapping it renames the rig on its rig PC. */
function RigName({ name }: { readonly name: string }) {
  const { client, config, activeRigId, status, refreshConfig, refreshNodes, refreshStatus } = useNode();
  const rigId = activeRigId ?? status?.rigId;
  const rig = config?.rigs.find((r) => r.id === rigId);
  const [draft, setDraft] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);

  const save = async () => {
    const next = draft?.trim();
    setDraft(null);
    if (!client || !config || !rig || !next || next === rig.name) return;
    try {
      await client.patchConfig({ rigs: config.rigs.map((r) => (r.id === rig.id ? { ...r, name: next } : r)) });
      setError(null);
      await Promise.all([refreshConfig(), refreshNodes(), refreshStatus()]);
    } catch (cause) {
      setError(message(cause));
    }
  };

  if (draft !== null) {
    return (
      <Input
        autoFocus
        value={draft}
        onChangeText={setDraft}
        onSubmitEditing={() => void save()}
        onBlur={() => void save()}
        onKeyPress={(e) => {
          if (e.nativeEvent.key === "Escape") setDraft(null);
        }}
        accessibilityLabel="Rig name"
        className="h-10 min-w-56 text-xl font-bold"
      />
    );
  }
  return (
    <View>
      <Pressable
        disabled={!rig}
        onPress={() => setDraft(name)}
        accessibilityLabel={`Rename ${name}`}
        className="group flex-row items-center gap-2"
      >
        <Text className="text-2xl font-bold tracking-tight" numberOfLines={1}>
          {name}
        </Text>
        {rig ? <Pencil size={14} color="#71717a" /> : null}
      </Pressable>
      {error ? <Text className="text-xs text-destructive">{error}</Text> : null}
    </View>
  );
}

function RigActions({ wide }: { readonly wide: boolean }) {
  const { client, activeRigId, status, refreshStatus } = useNode();
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  if (!client || status?.control.state !== "online") return null;

  const act = async (steps: ReadonlyArray<() => Promise<{ ok: boolean; detail?: string }>>) => {
    setBusy(true);
    setError(null);
    try {
      for (const step of steps) {
        const res = await step();
        if (!res.ok) {
          setError(res.detail ?? "That didn't work.");
          break;
        }
      }
      await refreshStatus();
    } catch (cause) {
      setError(message(cause));
    } finally {
      setBusy(false);
    }
  };
  const stopSequence = () => client.sequenceCommand({ action: "stop" }, activeRigId);
  const park = () => client.equipmentCommand({ target: "mount", action: "park" }, activeRigId);
  const mountUp = status.devices.some((d) => d.kind === "mount" && d.connected) && status.mount && !status.mount.parked;
  const running = status.sequence?.running;

  return (
    <View className={cn("gap-1", wide ? "items-end" : "items-start")}>
      <View className="flex-row gap-2">
        {running ? (
          <Button variant="outline" size="sm" disabled={busy} onPress={() => void act([stopSequence])}>
            <Text>Stop sequence</Text>
          </Button>
        ) : status.sequence?.loadedName ? (
          <Button
            variant="outline"
            size="sm"
            disabled={busy}
            onPress={() => void act([() => client.sequenceCommand({ action: "start" }, activeRigId)])}
          >
            <Text>Start sequence</Text>
          </Button>
        ) : null}
        {mountUp ? (
          <Button
            variant="outline"
            size="sm"
            disabled={busy}
            onPress={() => void act(running ? [stopSequence, park] : [park])}
          >
            <Text>{running ? "Stop & park" : "Park"}</Text>
          </Button>
        ) : null}
      </View>
      {error ? <Text className="text-xs text-destructive">{error}</Text> : null}
    </View>
  );
}

/** Whether the rig PC installs new node releases on its own. */
function AutoUpdateRow() {
  const { client, config, refreshConfig } = useNode();
  const [saving, setSaving] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  if (!client || !config) return null;
  const set = async (autoUpdate: boolean) => {
    setSaving(true);
    setError(null);
    try {
      await client.patchConfig({ autoUpdate });
      await refreshConfig();
    } catch (cause) {
      setError(message(cause));
    } finally {
      setSaving(false);
    }
  };
  return (
    <View className="gap-1 border-t border-border pt-3">
      <View className="flex-row items-center gap-3">
        <Switch checked={config.autoUpdate} disabled={saving} onCheckedChange={(next) => void set(next)} />
        <View className="flex-1">
          <Text className="text-sm">Update automatically</Text>
          <Text className="text-xs text-muted-foreground">
            Checks for a new version every few hours and installs it, never while a rig is imaging.
          </Text>
        </View>
      </View>
      {error ? <Text className="text-xs text-destructive">{error}</Text> : null}
    </View>
  );
}

function ForgetRigPc({ onForgot }: { readonly onForgot: () => void }) {
  const { activeNodeId, nodes, removeNode } = useNode();
  const node = nodes?.find((n) => n.id === activeNodeId);
  const [confirming, setConfirming] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  if (!node) return null;
  return (
    <View className="gap-3 rounded-2xl border border-border bg-card p-4">
      <View className="flex-row flex-wrap items-center justify-between gap-3">
        <View className="flex-1">
          <Text className="text-sm font-semibold">Telescope connection</Text>
          <Text className="text-xs text-muted-foreground">
            {[nodeLabel(node.url), node.version && `v${node.version}`, node.reachable ? "reachable" : "not reachable"]
              .filter(Boolean)
              .join(" · ")}
          </Text>
        </View>
        {confirming ? (
          <View className="flex-row gap-2">
            <Button
              variant="destructive"
              size="sm"
              onPress={() =>
                void removeNode(node.id)
                  .then(onForgot)
                  .catch((cause: unknown) => setError(message(cause)))
              }
            >
              <Text>Forget connection</Text>
            </Button>
            <Button variant="ghost" size="sm" onPress={() => setConfirming(false)}>
              <Text>Keep</Text>
            </Button>
          </View>
        ) : (
          <Button variant="outline" size="sm" onPress={() => setConfirming(true)}>
            <Text>Forget connection</Text>
          </Button>
        )}
      </View>
      {confirming ? <Text className="text-xs text-muted-foreground">This removes every telescope on this connection from the fleet.</Text> : null}
      {error ? <Text className="text-xs text-destructive">{error}</Text> : null}
      <AutoUpdateRow />
    </View>
  );
}

export function RigView({
  wide,
  initialTab = "live",
  onBack,
  onAsk,
}: {
  readonly wide: boolean;
  readonly initialTab?: RigTab | undefined;
  readonly onBack: () => void;
  readonly onAsk: (prompt: string) => void;
}) {
  const { client, config, nodes, activeNodeId, activeRigId, status, statusError, statusLoading, refreshConfig, refreshStatus } = useNode();
  const [tab, setTab] = React.useState<RigTab>(initialTab);
  React.useEffect(() => {
    if (tab === "settings") void refreshConfig();
  }, [tab, refreshConfig]);
  const node = nodes?.find((n) => n.id === activeNodeId);
  const summary = node?.rigs.find((r) => r.id === (activeRigId ?? status?.rigId));
  const rig = config?.rigs.find((item) => item.id === (activeRigId ?? status?.rigId));
  const isEkos = status?.control.state === "online" && status.control.driver === "Ekos";
  const name = status?.rigName ?? summary?.name ?? "Rig";
  const activity = rigActivity(status, statusError);
  const subtitle = [
    status?.control.state === "online" ? status.control.driver : status?.provider?.toUpperCase(),
    node ? nodeLabel(node.url) : undefined,
    status?.safe === undefined ? undefined : status.safe ? "Safe" : "Unsafe",
  ]
    .filter(Boolean)
    .join(" · ");
  const setupNeeded = status && status.control.state !== "online";

  return (
    <View className="gap-5">
      <View className="gap-3">
        {wide ? (
          <View className="flex-row items-center gap-1">
            <Pressable onPress={onBack}>
              <Text className="text-xs text-muted-foreground web:hover:text-foreground">Tonight</Text>
            </Pressable>
            <ChevronRight size={12} color="#71717a" />
            <Text className="text-xs text-muted-foreground">{name}</Text>
          </View>
        ) : null}
        <View className={cn("gap-3", wide && "flex-row items-start justify-between")}>
          <View className="gap-1">
            <View className="flex-row flex-wrap items-center gap-3">
              <RigName name={name} />
              <StatusPill tone={activity.tone} label={activity.label} />
            </View>
            {subtitle ? <Text className="text-sm text-muted-foreground">{subtitle}</Text> : null}
            {statusError && !status ? <Text className="text-sm text-destructive">{statusError}</Text> : null}
          </View>
          <RigActions wide={wide} />
        </View>
        <View className="flex-row border-b border-border">
          {TABS.map((t) => (
            <Pressable
              key={t.id}
              onPress={() => setTab(t.id)}
              className={cn("-mb-px border-b-2 px-3 py-2.5", tab === t.id ? "border-foreground" : "border-transparent")}
            >
              <Text className={cn("text-sm", tab === t.id ? "font-semibold text-foreground" : "text-muted-foreground")}>
                {t.label}
              </Text>
            </Pressable>
          ))}
        </View>
      </View>

      {tab === "live" ? (
        !status ? (
          statusLoading ? <Text className="text-sm text-muted-foreground">Loading rig status…</Text> : null
        ) : setupNeeded ? (
          <View className={cn("gap-4", wide && "flex-row items-start")}>
            <View className={cn(wide && "flex-[3]")}>
              <RigSetupCard status={status} onConfigure={() => setTab("settings")} />
            </View>
            {status.control.state === "offline" ? (
              <View className={cn(wide && "flex-[2]")}>
                <EquipmentCard status={status} onSetUp={() => setTab("settings")} />
              </View>
            ) : null}
          </View>
        ) : (
          <View className={cn("gap-4", wide && "flex-row-reverse items-start")}>
            <View className={cn(wide && "flex-[2]")}>
              <EquipmentCard status={status} onSetUp={() => setTab("settings")} />
            </View>
            <View className={cn("gap-4", wide && "flex-[3]")}>
              <LiveFrameCard status={status} onOpenPlan={() => setTab("plan")} />
              <GuideGraphCard />
            </View>
          </View>
        )
      ) : tab === "plan" ? (
        <TargetsAndSequencesView onAskAgent={onAsk} />
      ) : tab === "frames" ? (
        <View className="gap-4">
          {status?.recentImages && status.recentImages.length > 0 ? (
            <FrameHistoryCard images={status.recentImages} />
          ) : (
            <Text className="text-sm text-muted-foreground">No frames this session yet.</Text>
          )}
          {status ? <PierCameraCard pierCamera={status.pierCamera} /> : null}
        </View>
      ) : (
        <View className="gap-4">
          {client && config && rig ? (
            <RigSessionCard
              client={client}
              config={config}
              rig={rig}
              isEkos={isEkos}
              filters={status?.filters}
              onSaved={async () => {
                await Promise.all([refreshConfig(), refreshStatus()]);
              }}
            />
          ) : null}
          <ProvidersSettingsView currentRigId={rig?.id} />
          <ForgetRigPc onForgot={onBack} />
          {rig ? (
            <View className="gap-2 rounded-2xl border border-border bg-card p-4">
              <Text className="text-sm font-semibold">{rig.name}</Text>
              <DeleteTelescopeButton key={rig.id} rig={rig} onDeleted={onBack} />
            </View>
          ) : null}
        </View>
      )}
    </View>
  );
}
