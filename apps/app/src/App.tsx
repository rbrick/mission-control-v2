import { PortalHost } from "@rn-primitives/portal";
import { ChevronLeft, FlaskConical, Moon, Plus, Settings, Sparkles } from "lucide-react-native";
import * as React from "react";
import { Image, Platform, Pressable, ScrollView, StatusBar, useWindowDimensions, View } from "react-native";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";
import { Uniwind, useUniwind } from "uniwind";

import { StatusDot } from "./components/StatusPill";
import { Text } from "./components/ui/text";
import { AssistantPanel, type AssistantRequest } from "./features/assistant/AssistantPanel";
import { ConnectCard } from "./features/connection/ConnectCard";
import { FleetView } from "./features/fleet/FleetView";
import { HalView, type HalChat } from "./features/hal/HalView";
import { RigView, type RigTab } from "./features/rig/RigView";
import { SettingsView } from "./features/settings/SettingsView";
import { nodeLabel } from "./lib/fleet";
import { rigActivity } from "./lib/rigStatus";
import { cn } from "./lib/utils";
import { NodeProvider, useNode } from "./state/nodeContext";
import { useFleetStatus, type FleetRig } from "./state/useFleetStatus";

type Page = "fleet" | "hal" | "rig" | "settings";

function Brand() {
  return (
    <View className="flex-row items-center gap-2.5">
      <Image accessible={false} source={require("../assets/telescope.png")} style={{ width: 24, height: 24 }} />
      <Text className="text-sm font-bold tracking-tight">Discovery</Text>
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
        <Moon size={15} color="#a1a1aa" />
        <Text className="text-sm">Tonight</Text>
      </NavItem>
      <NavItem active={page === "hal"} onPress={() => onPage("hal")}>
        <Sparkles size={15} color="#a5b4fc" />
        <Text className="flex-1 text-sm">HAL</Text>
        {Platform.OS === "web" ? <Text className="text-[11px] text-muted-foreground">⌘K</Text> : null}
      </NavItem>
      <View className="gap-0.5">
        <View className="flex-row items-center justify-between px-2.5 pb-1.5">
          <Text className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">Rigs</Text>
          <Pressable accessibilityLabel="Pair a Telescope" onPress={() => onPage("fleet")}>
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


/** Always on screen in simulate mode, so a pretend rig is never mistaken for a real one. */
function SimulateBanner({ onLeave }: { readonly onLeave: () => void }) {
  return (
    <View className="h-9 shrink-0 flex-row items-center gap-2 border-b border-amber-500/30 bg-amber-500/10 px-4">
      <FlaskConical size={13} color="#f59e0b" />
      <Text className="flex-1 text-xs text-amber-500" numberOfLines={1}>
        Simulate mode · a pretend rig, nothing here touches real equipment
      </Text>
      <Pressable accessibilityRole="button" onPress={onLeave} className="rounded-md px-2 py-1 web:hover:bg-amber-500/15">
        <Text className="text-xs font-medium text-amber-500">Leave</Text>
      </Pressable>
    </View>
  );
}
function DiscoveryShell() {
  const { theme } = useUniwind();
  const { hydrated, connection, nodes, activeRigKey, status, selectRig, simulating, disconnect } = useNode();
  const { width, height } = useWindowDimensions();
  const wide = width >= 960;
  const [page, setPage] = React.useState<Page>("fleet");
  const [rigInitialTab, setRigInitialTab] = React.useState<{ readonly tab: RigTab; readonly nonce: number }>({
    tab: "live",
    nonce: 0,
  });
  const rigs = useFleetStatus(page === "fleet" || page === "hal");
  const [assistantOpen, setAssistantOpen] = React.useState(false);
  const [request, setRequest] = React.useState<AssistantRequest>();
  const [halChat, setHalChat] = React.useState<HalChat>({ id: null, n: 0 });
  const onRig = page === "rig" && nodes !== null && nodes.length > 0;
  const dockAssistant = onRig && wide && assistantOpen;
  const mainWidth = width - (wide ? 240 : 0) - (dockAssistant ? 400 : 0);

  React.useEffect(() => {
    Uniwind.setTheme("dark");
  }, []);

  // On a rig page HAL opens beside it, about that rig; anywhere else it's the HAL page.
  const openHal = React.useCallback(() => {
    if (onRig) setAssistantOpen((open) => !open);
    else setPage("hal");
  }, [onRig]);
  const openHalRef = React.useRef(openHal);
  openHalRef.current = openHal;

  // ⌘K / Ctrl+K opens HAL wherever you are.
  React.useEffect(() => {
    if (Platform.OS !== "web" || typeof document === "undefined") return;
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        openHalRef.current();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);

  const ask = (text: string, send = true) => {
    if (onRig) {
      setAssistantOpen(true);
    } else {
      // Something asked from Tonight starts its own conversation on the HAL page.
      setHalChat((prev) => ({ id: null, n: prev.n + 1 }));
      setPage("hal");
    }
    if (text.trim()) setRequest((prev) => ({ text, send, nonce: (prev?.nonce ?? 0) + 1 }));
  };
  const openRig = (rig: FleetRig) => {
    selectRig(rig.nodeId, rig.rigId, rig.status);
    setRigInitialTab((prev) => ({ tab: "live", nonce: prev.nonce + 1 }));
    setPage("rig");
  };
  const openRigSettings = (nodeId: string, rigId: string) => {
    const match = rigs.find((r) => r.nodeId === nodeId && r.rigId === rigId);
    selectRig(nodeId, rigId, match?.status);
    setRigInitialTab((prev) => ({ tab: "settings", nonce: prev.nonce + 1 }));
    setPage("rig");
  };

  const activeRig = rigs.find((rig) => rig.key === activeRigKey);
  const rigName = status?.rigName ?? activeRig?.name ?? "this rig";
  const scopeLabel = onRig ? rigName : "your fleet";
  const pageContent = (
    <View className={cn("mx-auto w-full max-w-6xl", wide ? "px-10 py-8" : "p-4")}>
      {page === "settings" ? (
        <SettingsView onOpenRigSettings={openRigSettings} />
      ) : onRig ? (
        <RigView
          key={`${activeRigKey ?? ""}-${rigInitialTab.nonce}`}
          wide={mainWidth >= 900}
          initialTab={rigInitialTab.tab}
          onBack={() => setPage("fleet")}
          onAsk={(t) => ask(t, false)}
        />
      ) : (
        <FleetView rigs={rigs} onOpenRig={openRig} onAsk={(t) => ask(t)} />
      )}
    </View>
  );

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
      request={onRig ? request : undefined}
      onRequestHandled={() => setRequest(undefined)}
      onClose={() => setAssistantOpen(false)}
      onOpenSettings={() => {
        setPage("settings");
        setAssistantOpen(false);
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

        <View className="min-h-0 min-w-0 flex-1">
          {wide ? null : (
            <View className="flex-row items-center justify-between border-b border-border px-4 py-3">
              {page === "fleet" ? (
                <Brand />
              ) : (
                <Pressable className="flex-row items-center gap-1" onPress={() => setPage("fleet")}>
                  <ChevronLeft size={16} color="#a1a1aa" />
                  <Text className="text-sm text-muted-foreground">Tonight</Text>
                </Pressable>
              )}
              <View className="flex-row items-center gap-3">
                <Pressable accessibilityLabel="HAL" onPress={() => setPage("hal")} className="p-1">
                  <Sparkles size={17} color="#a5b4fc" />
                </Pressable>
                <Pressable accessibilityLabel="Settings" onPress={() => setPage("settings")} className="p-1">
                  <Settings size={17} color="#a1a1aa" />
                </Pressable>
              </View>
            </View>
          )}
          {simulating ? <SimulateBanner onLeave={disconnect} /> : null}
          {page === "hal" ? (
            <HalView
              width={mainWidth}
              rigs={rigs}
              chat={halChat}
              request={request}
              onChat={setHalChat}
              onRequestHandled={() => setRequest(undefined)}
              onOpenRig={openRig}
              onOpenSettings={() => setPage("settings")}
            />
          ) : Platform.OS === "web" ? (
            <main
              style={{
                flex: "1 1 0",
                minHeight: 0,
                overflowY: "auto",
                overscrollBehaviorY: "contain",
                contain: "layout paint",
                willChange: "scroll-position",
                transform: "translateZ(0)",
              }}
            >
              {pageContent}
            </main>
          ) : (
            <ScrollView className="min-h-0 flex-1">{pageContent}</ScrollView>
          )}
          {page === "hal" || (onRig && assistantOpen) ? null : (
            <View className="shrink-0 items-center px-4 pb-4 pt-2">
              <View className="w-full max-w-xl">
                <CommandBar
                  placeholder={onRig ? `Ask about ${rigName}, or tell it what to do…` : "Ask about your rigs, or tell one what to do…"}
                  hint={wide && Platform.OS === "web"}
                  onOpen={openHal}
                />
              </View>
            </View>
          )}
        </View>

        {dockAssistant ? <View className="w-[400px]" /> : null}
      </View>
      {/* Keep the same conversation mounted as the shell changes position. */}
      <View
        pointerEvents="box-none"
        className={cn(
          "absolute right-0",
          onRig ? "inset-y-0" : "bottom-0 items-center px-3 pb-3",
          !(onRig && assistantOpen) && "hidden",
        )}
        style={onRig && wide ? { width: 400 } : { left: !onRig && wide ? 240 : 0 }}
      >
        <View
          className={cn(
            "w-full overflow-hidden bg-background",
            onRig ? "flex-1" : "max-w-2xl rounded-2xl border border-border shadow-lg",
            onRig && wide && "border-l border-border",
          )}
          style={onRig ? undefined : { height: Math.min(650, height * (wide ? 0.78 : 0.74)) }}
        >
          {assistant}
        </View>
      </View>
    </SafeAreaView>
  );
}

export default function App() {
  return (
    <SafeAreaProvider>
      <NodeProvider>
        <DiscoveryShell />
        <PortalHost />
      </NodeProvider>
    </SafeAreaProvider>
  );
}
