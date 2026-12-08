import { LogOut, Moon, Sun } from "lucide-react-native";
import { View } from "react-native";
import { Uniwind, useUniwind } from "uniwind";

import { Button } from "../../components/ui/button";
import { Text } from "../../components/ui/text";
import { nodeLabel } from "../../lib/fleet";
import { useNode } from "../../state/nodeContext";
import { AgentProvidersCard } from "./AgentProvidersCard";

/** Settings for Mission Control itself; each rig's own settings live on its page. */
export function SettingsView() {
  const { connection, disconnect } = useNode();
  const { theme } = useUniwind();
  const dark = theme === "dark";

  return (
    <View className="gap-5">
      <Text className="text-2xl font-bold tracking-tight">Settings</Text>

      <View className="gap-3 rounded-2xl border border-border bg-card p-4">
        <View className="flex-row items-center justify-between gap-3">
          <View className="flex-1">
            <Text className="text-sm font-semibold">Mission Control server</Text>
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
    </View>
  );
}
