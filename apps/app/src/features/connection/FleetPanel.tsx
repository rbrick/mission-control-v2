import { Plus, Server, Trash2 } from "lucide-react-native";
import * as React from "react";
import { View } from "react-native";

import { Button } from "../../components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../../components/ui/card";
import { Text } from "../../components/ui/text";
import { nodeLabel } from "../../lib/fleet";
import { cn } from "../../lib/utils";
import { useNode, type NodeReachability } from "../../state/nodeContext";
import { ConnectCard } from "./ConnectCard";

function ReachabilityDot({ state }: { readonly state: NodeReachability | undefined }) {
  return (
    <View
      className={cn(
        "size-2 rounded-full",
        !state ? "bg-muted-foreground" : state.health ? "bg-success" : "bg-destructive",
      )}
    />
  );
}

/** The label for the header button: the rig being driven and the node it runs on. */
export function useActiveRigLabel(): string {
  const { connection, status, health, activeRigId } = useNode();
  if (!connection) return "No rig";
  const rigName =
    status?.rigName ?? health?.rigs.find((rig) => rig.id === (activeRigId ?? status?.rigId))?.name;
  return rigName ? `${rigName} · ${nodeLabel(connection.baseUrl)}` : nodeLabel(connection.baseUrl);
}

/** Every rig across every paired rig PC; picking one drives it, wherever it runs. */
export function FleetPanel({ onClose }: { readonly onClose: () => void }) {
  const { nodes, reachability, connection, activeRigId, status, selectRig, removeNode } = useNode();
  const [adding, setAdding] = React.useState(false);
  const [confirmRemove, setConfirmRemove] = React.useState<string | null>(null);
  const currentRigId = activeRigId ?? status?.rigId;

  return (
    <Card className="mb-4">
      <CardHeader className="flex-row items-start justify-between gap-2 pb-3">
        <View className="flex-1">
          <CardTitle>Rigs</CardTitle>
          <CardDescription>
            Each rig PC runs its own node. Pick a rig to drive it from here.
          </CardDescription>
        </View>
        {adding ? null : (
          <Button variant="outline" size="sm" onPress={() => setAdding(true)}>
            <Plus size={13} color="#a1a1aa" />
            <Text>Pair rig PC</Text>
          </Button>
        )}
      </CardHeader>
      <CardContent className="gap-3">
        {nodes.map((node) => {
          const state = reachability[node.baseUrl];
          const isActiveNode = node.baseUrl === connection?.baseUrl;
          const rigs = state?.health?.rigs ?? [];
          return (
            <View key={node.baseUrl} className="gap-2 rounded-lg border border-border p-3">
              <View className="flex-row items-center justify-between gap-2">
                <View className="flex-1 flex-row items-center gap-2">
                  <ReachabilityDot state={state} />
                  <Server size={13} color="#a1a1aa" />
                  <Text className="text-sm font-medium" numberOfLines={1}>
                    {nodeLabel(node.baseUrl)}
                  </Text>
                  {state?.health ? (
                    <Text className="text-xs text-muted-foreground">{`v${state.health.version}`}</Text>
                  ) : null}
                </View>
                {confirmRemove === node.baseUrl ? (
                  <View className="flex-row items-center gap-1">
                    <Button
                      variant="destructive"
                      size="sm"
                      onPress={() => {
                        setConfirmRemove(null);
                        removeNode(node.baseUrl);
                      }}
                    >
                      <Text>Forget</Text>
                    </Button>
                    <Button variant="ghost" size="sm" onPress={() => setConfirmRemove(null)}>
                      <Text>Keep</Text>
                    </Button>
                  </View>
                ) : (
                  <Button
                    variant="ghost"
                    size="icon"
                    accessibilityLabel={`Forget ${nodeLabel(node.baseUrl)}`}
                    onPress={() => setConfirmRemove(node.baseUrl)}
                  >
                    <Trash2 size={14} color="#a1a1aa" />
                  </Button>
                )}
              </View>
              {state?.error ? (
                <Text className="text-xs text-destructive">{state.error}</Text>
              ) : null}
              <View className="flex-row flex-wrap gap-2">
                {rigs.map((rig) => {
                  const selected = isActiveNode && rig.id === currentRigId;
                  return (
                    <Button
                      key={rig.id}
                      size="sm"
                      variant={selected ? "default" : "outline"}
                      onPress={() => {
                        selectRig(node.baseUrl, rig.id);
                        onClose();
                      }}
                    >
                      <Text>{`${rig.name} (${rig.provider.toUpperCase()})`}</Text>
                    </Button>
                  );
                })}
                {rigs.length === 0 ? (
                  <Button
                    size="sm"
                    variant={isActiveNode ? "default" : "outline"}
                    onPress={() => {
                      selectRig(node.baseUrl);
                      onClose();
                    }}
                  >
                    <Text>{state?.health ? "No rigs yet · set up" : "Open node"}</Text>
                  </Button>
                ) : null}
              </View>
            </View>
          );
        })}
        {adding ? <ConnectCard onDone={() => setAdding(false)} /> : null}
      </CardContent>
    </Card>
  );
}
