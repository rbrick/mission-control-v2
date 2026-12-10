import type { ObservatoryStatus } from "@discovery/protocol/observatory";
import type { ObservatorySettings } from "@discovery/protocol/settings";
import { ArrowUpRight, LogOut, Moon, Sun } from "lucide-react-native";
import * as React from "react";
import { View } from "react-native";
import { Uniwind, useUniwind } from "uniwind";

import { Alert, AlertDescription } from "../../components/ui/alert";
import { Button } from "../../components/ui/button";
import { Switch } from "../../components/ui/switch";
import { Text } from "../../components/ui/text";
import { useDesktopShell } from "../../lib/desktopShell";
import { nodeLabel } from "../../lib/fleet";
import { APP_VERSION, formatVersion, isOlder } from "../../lib/version";
import { useNode } from "../../state/nodeContext";
import { RigSessionCard } from "../providers/RigSessionCard";
import { AgentProvidersCard } from "./AgentProvidersCard";

function VersionRow({
  label,
  detail,
  version,
  note,
}: {
  readonly label: string;
  readonly detail?: string | undefined;
  readonly version: string;
  readonly note?: string | undefined;
}) {
  return (
    <View className="flex-row items-center justify-between gap-3">
      <View className="min-w-0 flex-1">
        <Text className="text-sm" numberOfLines={1}>
          {label}
        </Text>
        {detail ? (
          <Text className="text-xs text-muted-foreground" numberOfLines={1}>
            {detail}
          </Text>
        ) : null}
      </View>
      <View className="items-end">
        <Text className="font-mono text-sm">{version}</Text>
        {note ? <Text className="text-xs text-warning">{note}</Text> : null}
      </View>
    </View>
  );
}

/** The desktop app's own updates. Only shown inside the Discovery desktop app. */
function AppUpdatesCard() {
  const desktop = useDesktopShell();
  if (!desktop) return null;
  const { state } = desktop;
  return (
    <View className="gap-3 rounded-2xl border border-border bg-card p-4">
      <View className="flex-row flex-wrap items-center justify-between gap-3">
        <View className="flex-1">
          <Text className="text-sm font-semibold">App updates</Text>
          <Text className="text-xs text-muted-foreground">Discovery for desktop {formatVersion(state.version)}</Text>
        </View>
        <Button variant="outline" size="sm" disabled={!state.canUpdate} onPress={desktop.checkForUpdates}>
          <Text>Check for updates</Text>
        </Button>
      </View>
      <View className="flex-row items-center gap-3 border-t border-border pt-3">
        <Switch
          checked={state.autoUpdate}
          disabled={!state.canUpdate}
          onCheckedChange={(next) => desktop.setAutoUpdate(next)}
        />
        <View className="flex-1">
          <Text className="text-sm">Update automatically</Text>
          <Text className="text-xs text-muted-foreground">
            {state.canUpdate
              ? "Checks every few hours, downloads new versions in the background and asks before restarting."
              : "Development builds don't update themselves."}
          </Text>
        </View>
      </View>
    </View>
  );
}

/** What's running where: this app, the server it talks to, and every rig PC. */
function VersionsCard() {
  const { server, nodes } = useNode();
  const [serverVersion, setServerVersion] = React.useState<string | null>(null);
  React.useEffect(() => {
    if (!server) return;
    const abort = new AbortController();
    server
      .health(abort.signal)
      .then((health) => setServerVersion(health.version))
      .catch(() => undefined);
    return () => abort.abort();
  }, [server]);

  return (
    <View className="gap-3 rounded-2xl border border-border bg-card p-4">
      <View>
        <Text className="text-sm font-semibold">Versions</Text>
        <Text className="text-xs text-muted-foreground">
          The server and rig PCs update themselves (on a rig PC, from the Discovery Node tray icon); one that's behind may be waiting for a rig to finish imaging.
        </Text>
      </View>
      <VersionRow
        label="This app"
        version={formatVersion(APP_VERSION, "Development build")}
        note={isOlder(APP_VERSION, serverVersion) ? "Older than the server" : undefined}
      />
      <VersionRow label="Discovery server" version={formatVersion(serverVersion, "…")} />
      {(nodes ?? []).map((node) => (
        <VersionRow
          key={node.id}
          label={node.rigs.length > 0 ? node.rigs.map((rig) => rig.name).join(", ") : "Rig PC"}
          detail={`Rig PC · ${nodeLabel(node.url)}`}
          version={node.reachable ? formatVersion(node.version) : "Not reachable"}
          note={node.reachable && isOlder(node.version, serverVersion) ? "Older than the server" : undefined}
        />
      ))}
    </View>
  );
}

interface RigChoice {
  readonly key: string;
  readonly nodeId: string;
  readonly rigId: string;
  readonly name: string;
  readonly nodeUrl: string;
  readonly reachable: boolean;
}

/** Configure session and imaging settings for any paired rig right from the Settings page. */
function RigSettingsSection({
  onOpenRigSettings,
}: {
  readonly onOpenRigSettings?: ((nodeId: string, rigId: string) => void) | undefined;
}) {
  const { server, nodes, activeNodeId, activeRigId, refreshConfig, refreshStatus } = useNode();
  const choices = React.useMemo<ReadonlyArray<RigChoice>>(
    () =>
      (nodes ?? []).flatMap((node) =>
        node.rigs.map((rig) => ({
          key: `${node.id}/${rig.id}`,
          nodeId: node.id,
          rigId: rig.id,
          name: rig.name,
          nodeUrl: node.url,
          reachable: node.reachable,
        })),
      ),
    [nodes],
  );

  const defaultKey =
    (activeNodeId && activeRigId && choices.find((c) => c.nodeId === activeNodeId && c.rigId === activeRigId)?.key) ||
    choices[0]?.key;
  const [selectedKey, setSelectedKey] = React.useState<string | undefined>(defaultKey);
  React.useEffect(() => {
    if (!selectedKey || !choices.some((c) => c.key === selectedKey)) {
      setSelectedKey(defaultKey);
    }
  }, [choices, defaultKey, selectedKey]);

  const selected = choices.find((c) => c.key === selectedKey) ?? choices[0];
  const rigClient = React.useMemo(
    () => (server && selected ? server.rig(selected.nodeId) : null),
    [server, selected?.nodeId],
  );

  const [rigConfig, setRigConfig] = React.useState<ObservatorySettings | null>(null);
  const [rigStatus, setRigStatus] = React.useState<ObservatoryStatus | null>(null);
  const [loading, setLoading] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  const loadSelected = React.useCallback(async () => {
    if (!rigClient || !selected) return;
    setLoading(true);
    setError(null);
    try {
      const [cfgRes, stRes] = await Promise.all([
        rigClient.getConfig(),
        rigClient.status(selected.rigId).catch(() => null),
      ]);
      setRigConfig(cfgRes.observatory);
      setRigStatus(stRes);
    } catch (cause) {
      setRigConfig(null);
      setRigStatus(null);
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setLoading(false);
    }
  }, [rigClient, selected?.nodeId, selected?.rigId]);

  React.useEffect(() => {
    setRigConfig(null);
    setRigStatus(null);
    void loadSelected();
  }, [loadSelected]);

  if (!server || choices.length === 0) return null;

  const rig = rigConfig?.rigs.find((r) => r.id === selected?.rigId);
  const isEkos = rigStatus?.control.state === "online" && rigStatus.control.driver === "Ekos";

  return (
    <View className="gap-3">
      <View className="flex-row flex-wrap items-center justify-between gap-2">
        <View>
          <Text className="text-base font-semibold">Rig Configuration</Text>
          <Text className="text-xs text-muted-foreground">
            Startup, cooling, dithering, guiding, teardown, and filter settings stored per rig.
          </Text>
        </View>
        {choices.length > 1 ? (
          <View className="flex-row flex-wrap gap-1.5">
            {choices.map((choice) => (
              <Button
                key={choice.key}
                size="sm"
                variant={choice.key === selected?.key ? "default" : "outline"}
                onPress={() => setSelectedKey(choice.key)}
              >
                <Text>{choice.name}</Text>
              </Button>
            ))}
          </View>
        ) : null}
      </View>

      {error ? (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      ) : loading && !rig ? (
        <Text className="text-xs text-muted-foreground">Loading {selected?.name} settings…</Text>
      ) : rigClient && rigConfig && rig && selected ? (
        <RigSessionCard
          client={rigClient}
          config={rigConfig}
          rig={rig}
          isEkos={isEkos}
          filters={rigStatus?.filters}
          onSaved={async () => {
            await loadSelected();
            if (selected.nodeId === activeNodeId) {
              await Promise.all([refreshConfig(), refreshStatus()]);
            }
          }}
          headerRight={
            onOpenRigSettings ? (
              <Button
                variant="outline"
                size="sm"
                onPress={() => onOpenRigSettings(selected.nodeId, selected.rigId)}
              >
                <Text>Providers &amp; camera</Text>
                <ArrowUpRight size={13} color="#a1a1aa" />
              </Button>
            ) : undefined
          }
        />
      ) : null}
    </View>
  );
}

/** Settings for Discovery and every paired rig. */
export function SettingsView({
  onOpenRigSettings,
}: {
  readonly onOpenRigSettings?: ((nodeId: string, rigId: string) => void) | undefined;
} = {}) {
  const { connection, disconnect } = useNode();
  const { theme } = useUniwind();
  const dark = theme === "dark";

  return (
    <View className="gap-5">
      <Text className="text-2xl font-bold tracking-tight">Settings</Text>

      <RigSettingsSection onOpenRigSettings={onOpenRigSettings} />

      <View className="gap-3 rounded-2xl border border-border bg-card p-4">
        <View className="flex-row items-center justify-between gap-3">
          <View className="flex-1">
            <Text className="text-sm font-semibold">Discovery server</Text>
            <Text className="text-xs text-muted-foreground">
              {connection ? nodeLabel(connection.baseUrl) : "Not connected"}
            </Text>
          </View>
          <Button variant="outline" size="sm" onPress={disconnect}>
            <LogOut size={13} color="#a1a1aa" />
            <Text>Disconnect</Text>
          </Button>
        </View>
        <View className="flex-row items-center justify-between gap-3 border-t border-border pt-3">
          <Text className="text-sm">Appearance</Text>
          <Button variant="outline" size="sm" onPress={() => Uniwind.setTheme(dark ? "light" : "dark")}>
            {dark ? <Sun size={13} color="#a1a1aa" /> : <Moon size={13} color="#71717a" />}
            <Text>{dark ? "Light" : "Dark"}</Text>
          </Button>
        </View>
      </View>

      <AgentProvidersCard />
      <AppUpdatesCard />
      <VersionsCard />
    </View>
  );
}
