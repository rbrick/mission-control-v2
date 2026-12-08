import { PortalHost } from "@rn-primitives/portal";
import { ChevronDown, Moon, Sun, Telescope } from "lucide-react-native";
import * as React from "react";
import { ScrollView, StatusBar, View } from "react-native";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";
import { Uniwind, useUniwind } from "uniwind";

import { Button } from "./components/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "./components/ui/tabs";
import { Text } from "./components/ui/text";
import { AgentsView } from "./features/agents/AgentsView";
import { ConnectCard } from "./features/connection/ConnectCard";
import { FleetPanel, useActiveRigLabel } from "./features/connection/FleetPanel";
import { DashboardView } from "./features/observatory/DashboardView";
import { ProvidersSettingsView } from "./features/providers/ProvidersSettingsView";
import { TargetsAndSequencesView } from "./features/targets/TargetsAndSequencesView";
import { NodeProvider, useNode } from "./state/nodeContext";

type MainTab = "observatory" | "targets" | "providers" | "agents";

function MissionControlShell() {
  const { theme } = useUniwind();
  const { hydrated, connection, nodes, activeNodeId, activeRigId } = useNode();
  // With no rig PC paired yet there is nothing to drive; pairing one comes first.
  const needsRigPc = nodes !== null && nodes.length === 0;
  const rigLabel = useActiveRigLabel();
  const [fleetOpen, setFleetOpen] = React.useState(false);
  const [tab, setTab] = React.useState<MainTab>("observatory");
  const [agentDraft, setAgentDraft] = React.useState<{ text: string; nonce: number }>();
  const askAgent = (text: string) => {
    setAgentDraft((prev) => ({ text, nonce: (prev?.nonce ?? 0) + 1 }));
    setTab("agents");
  };

  React.useEffect(() => {
    Uniwind.setTheme("dark");
  }, []);

  const isDark = theme === "dark";

  return (
    <SafeAreaView className="flex-1 bg-background">
      <StatusBar barStyle={isDark ? "light-content" : "dark-content"} />
      <View className="border-b border-border bg-card px-4 py-3">
        <View className="mx-auto w-full max-w-6xl flex-row items-center justify-between gap-3">
          <View className="flex-row items-center gap-2.5">
            <Telescope size={20} color={isDark ? "#fafafa" : "#09090b"} />
            <Text className="text-base font-bold tracking-tight">Mission Control</Text>
          </View>
          <View className="flex-row items-center gap-2">
            <Button
              variant="ghost"
              size="icon"
              onPress={() => Uniwind.setTheme(isDark ? "light" : "dark")}
            >
              {isDark ? (
                <Sun size={16} color="#fafafa" />
              ) : (
                <Moon size={16} color="#09090b" />
              )}
            </Button>
            {connection ? (
              <Button
                variant={fleetOpen ? "secondary" : "outline"}
                size="sm"
                className="max-w-64"
                onPress={() => setFleetOpen((open) => !open)}
              >
                <Text numberOfLines={1}>{rigLabel}</Text>
                <ChevronDown size={13} color={isDark ? "#fafafa" : "#09090b"} />
              </Button>
            ) : null}
          </View>
        </View>
      </View>

      <ScrollView className="flex-1" contentContainerClassName="p-4 pb-12">
        <View className="mx-auto w-full max-w-6xl">
          {!hydrated ? null : !connection ? (
            <ConnectCard />
          ) : (
            <>
            {fleetOpen || needsRigPc ? <FleetPanel onClose={() => setFleetOpen(false)} /> : null}
            {needsRigPc ? (
              <AgentsView draft={agentDraft} />
            ) : (
            <Tabs value={tab} onValueChange={(next) => setTab(next as MainTab)}>
              <TabsList className="mb-2 self-start">
                <TabsTrigger value="observatory">
                  <Text>Observatory</Text>
                </TabsTrigger>
                <TabsTrigger value="targets">
                  <Text>Targets</Text>
                </TabsTrigger>
                <TabsTrigger value="providers">
                  <Text>Providers</Text>
                </TabsTrigger>
                <TabsTrigger value="agents">
                  <Text>Agents</Text>
                </TabsTrigger>
              </TabsList>

              <TabsContent value="observatory">
                {/* Keyed so each rig starts from its own state rather than the last one's. */}
                <DashboardView
                  key={`${activeNodeId ?? ""}|${activeRigId ?? ""}`}
                  onOpenProviders={() => setTab("providers")}
                />
              </TabsContent>
              <TabsContent value="targets">
                <TargetsAndSequencesView key={activeNodeId} onAskAgent={askAgent} />
              </TabsContent>
              <TabsContent value="providers">
                <ProvidersSettingsView key={activeNodeId} />
              </TabsContent>
              <TabsContent value="agents">
                <AgentsView draft={agentDraft} />
              </TabsContent>
            </Tabs>
            )}
            </>
          )}
        </View>
      </ScrollView>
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
