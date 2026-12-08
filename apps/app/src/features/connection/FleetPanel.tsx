import type { PairedNode } from "@mission-control/protocol/client";
import { LogOut, Plus, Server, Trash2 } from "lucide-react-native";
import * as React from "react";
import { View } from "react-native";

import { Alert, AlertDescription } from "../../components/ui/alert";
import { Button } from "../../components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../../components/ui/card";
import { Input } from "../../components/ui/input";
import { Text } from "../../components/ui/text";
import { nodeLabel } from "../../lib/fleet";
import { cn } from "../../lib/utils";
import { useNode } from "../../state/nodeContext";

/** The label for the header button: the rig being driven and the rig PC it runs on. */
export function useActiveRigLabel(): string {
  const { nodes, activeNodeId, activeRigId, status } = useNode();
  const node = nodes?.find((n) => n.id === activeNodeId);
  if (!node) return nodes && nodes.length === 0 ? "Pair a rig PC" : "Rigs";
  const rigName =
    status?.rigName ?? node.rigs.find((rig) => rig.id === (activeRigId ?? status?.rigId))?.name;
  return rigName ? `${rigName} · ${nodeLabel(node.url)}` : nodeLabel(node.url);
}

function PairNodeForm({ onDone }: { readonly onDone?: (() => void) | undefined }) {
  const { pairNode } = useNode();
  const [link, setLink] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  const submit = async () => {
    if (!link.trim()) return;
    setBusy(true);
    setError(null);
    try {
      await pairNode(link);
      setLink("");
      onDone?.();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <View className="gap-2 rounded-lg border border-dashed border-border p-3">
      <Text className="text-sm font-medium">Pair a rig PC</Text>
      <Text className="text-xs text-muted-foreground">
        On the rig PC, run <Text className="font-mono text-xs">mission-control-node pair</Text> and
        paste one of its links here. The server keeps the rig PC's token; this device never needs it.
      </Text>
      <Input
        value={link}
        onChangeText={setLink}
        autoCapitalize="none"
        autoCorrect={false}
        placeholder="http://rig-pc:3790/#token=…"
        accessibilityLabel="Rig PC link"
      />
      {error ? (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      ) : null}
      <View className="flex-row gap-2">
        <Button className="flex-1" disabled={busy || !link.trim()} onPress={() => void submit()}>
          <Text>{busy ? "Pairing…" : "Pair rig PC"}</Text>
        </Button>
        {onDone ? (
          <Button variant="outline" disabled={busy} onPress={onDone}>
            <Text>Cancel</Text>
          </Button>
        ) : null}
      </View>
    </View>
  );
}

function NodeRow({
  node,
  onPicked,
}: {
  readonly node: PairedNode;
  readonly onPicked: () => void;
}) {
  const { activeNodeId, activeRigId, status, selectRig, removeNode } = useNode();
  const [confirming, setConfirming] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const isActive = node.id === activeNodeId;
  const currentRigId = activeRigId ?? status?.rigId;
  const label = nodeLabel(node.url);

  const forget = async () => {
    try {
      await removeNode(node.id);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      setConfirming(false);
    }
  };

  return (
    <View className="gap-2 rounded-lg border border-border p-3">
      <View className="flex-row items-center justify-between gap-2">
        <View className="flex-1 flex-row items-center gap-2">
          <View
            className={cn("size-2 rounded-full", node.reachable ? "bg-success" : "bg-destructive")}
          />
          <Server size={13} color="#a1a1aa" />
          <Text className="text-sm font-medium" numberOfLines={1}>
            {label}
          </Text>
          {node.version ? (
            <Text className="text-xs text-muted-foreground">{`v${node.version}`}</Text>
          ) : null}
        </View>
        {confirming ? (
          <View className="flex-row items-center gap-1">
            <Button variant="destructive" size="sm" onPress={() => void forget()}>
              <Text>Forget</Text>
            </Button>
            <Button variant="ghost" size="sm" onPress={() => setConfirming(false)}>
              <Text>Keep</Text>
            </Button>
          </View>
        ) : (
          <Button
            variant="ghost"
            size="icon"
            accessibilityLabel={`Forget ${label}`}
            onPress={() => setConfirming(true)}
          >
            <Trash2 size={14} color="#a1a1aa" />
          </Button>
        )}
      </View>
      {node.error ? <Text className="text-xs text-destructive">{node.error}</Text> : null}
      {error ? <Text className="text-xs text-destructive">{error}</Text> : null}
      <View className="flex-row flex-wrap gap-2">
        {node.rigs.map((rig) => (
          <Button
            key={rig.id}
            size="sm"
            variant={isActive && rig.id === currentRigId ? "default" : "outline"}
            onPress={() => {
              selectRig(node.id, rig.id);
              onPicked();
            }}
          >
            <Text>{`${rig.name} (${rig.provider.toUpperCase()})`}</Text>
          </Button>
        ))}
        {node.rigs.length === 0 ? (
          <Button
            size="sm"
            variant={isActive ? "default" : "outline"}
            onPress={() => {
              selectRig(node.id);
              onPicked();
            }}
          >
            <Text>{node.reachable ? "No rigs yet · set up" : "Open rig PC"}</Text>
          </Button>
        ) : null}
      </View>
    </View>
  );
}

/** Every rig on every rig PC the server has paired; picking one drives it, wherever it runs. */
export function FleetPanel({ onClose }: { readonly onClose: () => void }) {
  const { connection, nodes, nodesError, disconnect } = useNode();
  const [adding, setAdding] = React.useState(false);

  return (
    <Card className="mb-4">
      <CardHeader className="flex-row items-start justify-between gap-2 pb-3">
        <View className="flex-1">
          <CardTitle>Rigs</CardTitle>
          <CardDescription>
            {connection
              ? `Rig PCs paired with the Mission Control server at ${nodeLabel(connection.baseUrl)}.`
              : "Rig PCs paired with your Mission Control server."}
          </CardDescription>
        </View>
        {adding || nodes?.length === 0 ? null : (
          <Button variant="outline" size="sm" onPress={() => setAdding(true)}>
            <Plus size={13} color="#a1a1aa" />
            <Text>Pair rig PC</Text>
          </Button>
        )}
      </CardHeader>
      <CardContent className="gap-3">
        {nodesError ? (
          <Alert variant="destructive">
            <AlertDescription>{nodesError}</AlertDescription>
          </Alert>
        ) : null}
        {nodes?.map((node) => <NodeRow key={node.id} node={node} onPicked={onClose} />)}
        {adding || nodes?.length === 0 ? (
          <PairNodeForm onDone={nodes && nodes.length > 0 ? () => setAdding(false) : undefined} />
        ) : null}
        <View className="flex-row justify-end">
          <Button variant="ghost" size="sm" onPress={disconnect}>
            <LogOut size={13} color="#a1a1aa" />
            <Text>Disconnect from server</Text>
          </Button>
        </View>
      </CardContent>
    </Card>
  );
}
