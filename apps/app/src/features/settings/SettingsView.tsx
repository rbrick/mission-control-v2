import { ArrowUpRight, LogOut, Moon, Sun } from "lucide-react-native";
import * as React from "react";
import { View } from "react-native";
import { Uniwind, useUniwind } from "uniwind";

import { Button } from "../../components/ui/button";
import { Switch } from "../../components/ui/switch";
import { Text } from "../../components/ui/text";
import { useDesktopShell } from "../../lib/desktopShell";
import { nodeLabel } from "../../lib/fleet";
import { APP_VERSION, formatVersion, isOlder } from "../../lib/version";
import { useNode } from "../../state/nodeContext";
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

/** Quick links to each rig's own Settings tab (session, imaging, providers, pier camera). */
function RigSettingsLinksCard({
  onOpenRigSettings,
}: {
  readonly onOpenRigSettings?: ((nodeId: string, rigId: string) => void) | undefined;
}) {
  const { nodes } = useNode();
  const rigs = React.useMemo(
    () =>
      (nodes ?? []).flatMap((node) =>
        node.rigs.map((rig) => ({
          key: `${node.id}/${rig.id}`,
          nodeId: node.id,
          rigId: rig.id,
          name: rig.name,
          detail: `${rig.provider.toUpperCase()} · ${nodeLabel(node.url)}`,
        })),
      ),
    [nodes],
  );

  if (!onOpenRigSettings || rigs.length === 0) return null;

  return (
    <View className="gap-3 rounded-2xl border border-border bg-card p-4">
      <View>
        <Text className="text-sm font-semibold">Rig settings</Text>
        <Text className="text-xs text-muted-foreground">
          Session, cooling, dithering, filters, providers, and pier camera settings live on each rig&apos;s Settings tab.
        </Text>
      </View>
      {rigs.map((rig) => (
        <View key={rig.key} className="flex-row items-center justify-between gap-3 border-t border-border pt-3">
          <View className="min-w-0 flex-1">
            <Text className="text-sm font-medium" numberOfLines={1}>
              {rig.name}
            </Text>
            <Text className="text-xs text-muted-foreground" numberOfLines={1}>
              {rig.detail}
            </Text>
          </View>
          <Button variant="outline" size="sm" onPress={() => onOpenRigSettings(rig.nodeId, rig.rigId)}>
            <Text>Configure</Text>
            <ArrowUpRight size={13} color="#a1a1aa" />
          </Button>
        </View>
      ))}
    </View>
  );
}

/** Settings for Discovery itself; each rig's own settings live on its Settings tab. */
export function SettingsView({
  onOpenRigSettings,
}: {
  readonly onOpenRigSettings?: ((nodeId: string, rigId: string) => void) | undefined;
} = {}) {
  const { connection, disconnect, simulating } = useNode();
  const { theme } = useUniwind();
  const dark = theme === "dark";

  return (
    <View className="gap-5">
      <Text className="text-2xl font-bold tracking-tight">Settings</Text>

      <View className="gap-3 rounded-2xl border border-border bg-card p-4">
        <View className="flex-row items-center justify-between gap-3">
          <View className="flex-1">
            <Text className="text-sm font-semibold">{simulating ? "Simulate mode" : "Discovery server"}</Text>
            <Text className="text-xs text-muted-foreground">
              {simulating ? "A pretend server and rig inside this app" : connection ? nodeLabel(connection.baseUrl) : "Not connected"}
            </Text>
          </View>
          <Button variant="outline" size="sm" onPress={disconnect}>
            <LogOut size={13} color="#a1a1aa" />
            <Text>{simulating ? "Leave simulate mode" : "Disconnect"}</Text>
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

      <RigSettingsLinksCard onOpenRigSettings={onOpenRigSettings} />
      <AgentProvidersCard />
      <AppUpdatesCard />
      <VersionsCard />
    </View>
  );
}
