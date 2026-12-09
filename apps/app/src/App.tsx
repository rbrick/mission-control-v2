import { PortalHost } from "@rn-primitives/portal";
import { ChevronLeft, LayoutGrid, Plus, Settings, Sparkles } from "lucide-react-native";
import * as React from "react";
import { Platform, Pressable, ScrollView, StatusBar, useWindowDimensions, View } from "react-native";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";
import { Uniwind, useUniwind } from "uniwind";

import { StatusDot } from "./components/StatusPill";
import { Text } from "./components/ui/text";
import { AssistantPanel, type AssistantRequest } from "./features/assistant/AssistantPanel";
import { ConnectCard } from "./features/connection/ConnectCard";
import { FleetView } from "./features/fleet/FleetView";
import { RigView } from "./features/rig/RigView";
import { SettingsView } from "./features/settings/SettingsView";
import { nodeLabel } from "./lib/fleet";
import { rigActivity } from "./lib/rigStatus";
import { cn } from "./lib/utils";
import { NodeProvider, useNode } from "./state/nodeContext";
import { useFleetStatus, type FleetRig } from "./state/useFleetStatus";

type Page = "fleet" | "rig" | "settings";

function Brand() {
  return (
    <View className="flex-row items-center gap-2.5">
      <View className="size-6 rounded-md bg-indigo-400" />
      <Text className="text-sm font-bold tracking-tight">Mission Control</Text>
    </View>
  );
}

function NavItem({
  active,
  onPress,
  children,
}: {
  readonly active: boolean;
  readonly onPress: () => void;
  readonly children: React.ReactNode;
}) {
  return (
    <Pressable
      onPress={onPress}
      className={cn("flex-row items-center gap-2.5 rounded-lg px-2.5 py-2 web:hover:bg-muted", active && "bg-muted")}
    >
      {children}
    </Pressable>
  );
}

function Sidebar({
  page,
  rigs,
  activeKey,
  onPage,
  onOpenRig,
}: {
  readonly page: Page;
  readonly rigs: ReadonlyArray<FleetRig>;
  readonly activeKey: string | undefined;
  readonly onPage: (page: Page) => void;
  readonly onOpenRig: (rig: FleetRig) => void;
}) {
  const { connection } = useNode();
  return (
    <View className="w-60 gap-6 border-r border-border px-3 py-5">
      <View className="px-2.5">
        <Brand />
      </View>
      <NavItem active={page === "fleet"} onPress={() => onPage("fleet")}>
        <LayoutGrid size={15} color="#a1a1aa" />
        <Text className="text-sm">Fleet</Text>
      </NavItem>
      <View className="gap-0.5">
        <View className="flex-row items-center justify-between px-2.5 pb-1.5">
          <Text className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">Rigs</Text>
          <Pressable accessibilityLabel="Pair a rig PC" onPress={() => onPage("fleet")}>
            <Plus size={14} color="#71717a" />
          </Pressable>
        </View>
        {rigs.map((rig) => {
          const activity = rigActivity(rig.status, rig.error);
          return (
            <NavItem key={rig.key} active={page === "rig" && rig.key === activeKey} onPress={() => onOpenRig(rig)}>
              <StatusDot tone={activity.tone} />
              <Text className="flex-1 text-sm" numberOfLines={1}>
                {rig.name}
              </Text>
              <Text className="text-xs text-muted-foreground">{activity.label}</Text>
            </NavItem>
          );
        })}
      </View>
      <View className="flex-1" />
      <NavItem active={page === "settings"} onPress={() => onPage("settings")}>
        <Settings size={15} color="#a1a1aa" />
        <Text className="text-sm">Settings</Text>
      </NavItem>
      {connection ? (
        <View className="flex-row items-center gap-2 border-t border-border px-2.5 pt-4">
          <StatusDot tone="good" />
          <Text className="text-xs text-muted-foreground" numberOfLines={1}>
            {nodeLabel(connection.baseUrl)}
          </Text>
        </View>
      ) : null}
    </View>
  );
}

/** The always-there way in to the assistant; ⌘K / Ctrl+K opens it on web and desktop. */
function CommandBar({ placeholder, hint, onOpen }: { readonly placeholder: string; readonly hint: boolean; readonly onOpen: () => void }) {
  return (
    <Pressable
      onPress={onOpen}
      className="flex-row items-center gap-2.5 rounded-2xl border border-border bg-card px-4 py-3 shadow-lg web:hover:border-zinc-600"
    >
      <Sparkles size={15} color="#a5b4fc" />
      <Text className="flex-1 text-sm text-muted-foreground" numberOfLines={1}>
        {placeholder}
      </Text>
      {hint ? (
        <Text className="rounded border border-border px-1.5 text-[11px] text-muted-foreground">⌘K</Text>
      ) : null}
    </Pressable>
  );
}

function MissionControlShell() {
  const { theme } = useUniwind();
  const { hydrated, connection, nodes, activeRigKey, status, selectRig } = useNode();
  const { width } = useWindowDimensions();
  const wide = width >= 960;
  const [page, setPage] = React.useState<Page>("fleet");
  const rigs = useFleetStatus(page === "fleet");
  const [assistantOpen, setAssistantOpen] = React.useState(false);
  const [request, setRequest] = React.useState<AssistantRequest>();
  const mainWidth = width - (wide ? 240 + (assistantOpen ? 400 : 0) : 0);

  React.useEffect(() => {
    Uniwind.setTheme("dark");
  }, []);

  // ⌘K / Ctrl+K toggles the assistant wherever you are.
  React.useEffect(() => {
    if (Platform.OS !== "web" || typeof document === "undefined") return;
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setAssistantOpen((open) => !open);
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);

  const ask = (text: string, send = true) => {
    setAssistantOpen(true);
    if (text.trim()) setRequest((prev) => ({ text, send, nonce: (prev?.nonce ?? 0) + 1 }));
  };
  const openRig = (rig: FleetRig) => {
    selectRig(rig.nodeId, rig.rigId, rig.status);
    setPage("rig");
  };

  const activeRig = rigs.find((rig) => rig.key === activeRigKey);
  const rigName = status?.rigName ?? activeRig?.name ?? "this rig";
  const onRig = page === "rig" && nodes !== null && nodes.length > 0;
  const scopeLabel = onRig ? rigName : "your fleet";

  if (!hydrated) return <SafeAreaView className="flex-1 bg-background" />;
  if (!connection) {
    return (
      <SafeAreaView className="flex-1 bg-background">
        <ScrollView contentContainerClassName="p-4 pt-16">
          <View className="mx-auto w-full max-w-lg gap-6">
            <Brand />
            <ConnectCard />
          </View>
        </ScrollView>
      </SafeAreaView>
    );
  }

  const assistant = (
    <AssistantPanel
      open={assistantOpen}
      rigKey={onRig ? activeRigKey : undefined}
      scopeLabel={scopeLabel}
      request={request}
      onClose={() => setAssistantOpen(false)}
      onOpenSettings={() => {
        setPage("settings");
        if (!wide) setAssistantOpen(false);
      }}
    />
  );

  return (
    <SafeAreaView className="flex-1 bg-background">
      <StatusBar barStyle={theme === "dark" ? "light-content" : "dark-content"} />
      <View className="flex-1 flex-row">
        {wide ? (
          <Sidebar page={page} rigs={rigs} activeKey={activeRigKey} onPage={setPage} onOpenRig={openRig} />
        ) : null}

        <View className="flex-1">
          {wide ? null : (
            <View className="flex-row items-center justify-between border-b border-border px-4 py-3">
              {page === "fleet" ? (
                <Brand />
              ) : (
                <Pressable className="flex-row items-center gap-1" onPress={() => setPage("fleet")}>
                  <ChevronLeft size={16} color="#a1a1aa" />
                  <Text className="text-sm text-muted-foreground">Fleet</Text>
                </Pressable>
              )}
              <Pressable accessibilityLabel="Settings" onPress={() => setPage("settings")} className="p-1">
                <Settings size={17} color="#a1a1aa" />
              </Pressable>
            </View>
          )}
          <ScrollView className="flex-1" contentContainerClassName={cn("pb-28", wide ? "px-10 py-8" : "p-4")}>
            <View className="mx-auto w-full max-w-6xl">
              {page === "settings" ? (
                <SettingsView />
              ) : onRig ? (
                <RigView key={activeRigKey} wide={mainWidth >= 900} onBack={() => setPage("fleet")} onAsk={(t) => ask(t, false)} />
              ) : (
                <FleetView rigs={rigs} onOpenRig={openRig} onAsk={(t) => ask(t)} />
              )}
            </View>
          </ScrollView>
          {assistantOpen ? null : (
            <View className="absolute bottom-0 left-0 right-0 items-center p-4">
              <View className="w-full max-w-xl">
                <CommandBar
                  placeholder={onRig ? `Ask about ${rigName}, or tell it what to do…` : "Ask about your rigs, or tell one what to do…"}
                  hint={wide && Platform.OS === "web"}
                  onOpen={() => setAssistantOpen(true)}
                />
              </View>
            </View>
          )}
        </View>

        {/* Kept mounted while closed so the conversation is still there when it reopens. */}
        {wide ? <View className={cn("w-[400px] border-l border-border", !assistantOpen && "hidden")}>{assistant}</View> : null}
      </View>
      {wide ? null : <View className={cn("absolute inset-0 bg-background", !assistantOpen && "hidden")}>{assistant}</View>}
    </SafeAreaView>
  );
}

export default function App() {
  return (
    <SafeAreaProvider>
      <NodeProvider>
        <MissionControlShell />
        <PortalHost />
      </NodeProvider>
    </SafeAreaProvider>
  );
}
