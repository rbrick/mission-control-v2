import type { RigConfig } from "@mission-control/protocol/settings";
import * as React from "react";
import { View } from "react-native";

import { Button } from "../../components/ui/button";
import { Text } from "../../components/ui/text";
import { useNode } from "../../state/nodeContext";

export function DeleteTelescopeButton({
  rig,
  disabled,
  onDeleted,
}: {
  readonly rig: RigConfig;
  readonly disabled?: boolean;
  readonly onDeleted?: () => void;
}) {
  const { client, activeRigId, status, setActiveRigId, refreshConfig, refreshNodes } = useNode();
  const [confirming, setConfirming] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string>();

  const remove = async () => {
    if (!client || busy) return;
    setBusy(true);
    setError(undefined);
    try {
      const { observatory } = await client.getConfig();
      const remaining = observatory.rigs.filter((item) => item.id !== rig.id);
      const nextDefault = remaining.find((item) => item.id === observatory.defaultRigId) ?? remaining[0];
      if (remaining.length !== observatory.rigs.length) {
        await client.patchConfig({ rigs: remaining, defaultRigId: nextDefault?.id ?? null });
      }
      if ((activeRigId ?? status?.rigId) === rig.id) setActiveRigId(nextDefault?.id);
      await Promise.all([refreshConfig(), refreshNodes()]);
      setConfirming(false);
      onDeleted?.();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <View className="gap-2">
      {confirming ? (
        <>
          <Text className="text-sm">Delete {rig.name} from Mission Control?</Text>
          <View className="flex-row flex-wrap gap-2">
            <Button variant="destructive" size="sm" disabled={disabled || busy} onPress={() => void remove()}>
              <Text>{busy ? "Deleting…" : "Delete telescope"}</Text>
            </Button>
            <Button variant="outline" size="sm" disabled={busy} onPress={() => setConfirming(false)}>
              <Text>Cancel</Text>
            </Button>
          </View>
        </>
      ) : (
        <Button variant="outline" size="sm" className="self-start" disabled={disabled} onPress={() => setConfirming(true)}>
          <Text className="text-destructive">Delete telescope</Text>
        </Button>
      )}
      {error ? <Text className="text-xs text-destructive">{error}</Text> : null}
    </View>
  );
}
