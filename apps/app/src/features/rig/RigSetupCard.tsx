import type { ObservatoryStatus } from "@mission-control/protocol/observatory";
import { Play, Sparkles } from "lucide-react-native";
import * as React from "react";
import { View } from "react-native";

import { Alert, AlertDescription } from "../../components/ui/alert";
import { Button } from "../../components/ui/button";
import { Text } from "../../components/ui/text";
import { useNode } from "../../state/nodeContext";

const message = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));

/** Shown instead of the live view while the rig PC has no rig, or its software isn't running. */
export function RigSetupCard({
  status,
  onConfigure,
}: {
  readonly status: ObservatoryStatus;
  readonly onConfigure: () => void;
}) {
  const { client, activeRigId, refreshConfig, refreshStatus, refreshNodes } = useNode();
  const [busy, setBusy] = React.useState(false);
  const [notes, setNotes] = React.useState<ReadonlyArray<string>>([]);
  const [profiles, setProfiles] = React.useState<ReadonlyArray<{ id: string; name: string }> | null>(null);

  const autoDetect = async () => {
    if (!client) return;
    setBusy(true);
    setNotes([]);
    try {
      const res = await client.autoSetup();
      await Promise.all([refreshConfig(), refreshStatus(), refreshNodes()]);
      setNotes(
        res.added.length === 0
          ? ["No NINA, ASCOM Alpaca or INDI found on this PC. Start one of them, or add the rig by hand.", ...res.discovery.warnings]
          : res.discovery.warnings,
      );
    } catch (cause) {
      setNotes([message(cause)]);
    } finally {
      setBusy(false);
    }
  };

  const startNina = async (profileId?: string) => {
    if (!client) return;
    setBusy(true);
    setNotes([]);
    setProfiles(null);
    try {
      const res = await client.sequenceCommand({ action: "launch", ...(profileId ? { profileId } : {}) }, activeRigId);
      if (!res.ok) setNotes([res.detail]);
      await refreshStatus();
    } catch (cause) {
      setNotes([message(cause)]);
    } finally {
      setBusy(false);
    }
  };

  const notConfigured = status.control.state === "notConfigured";

  return (
    <View className="gap-4 rounded-2xl border border-border bg-card p-5">
      <View className="gap-1">
        <Text className="text-base font-semibold">
          {notConfigured ? "Set up this rig" : `${status.provider === "nina" ? "NINA" : "The rig software"} isn't answering`}
        </Text>
        <Text className="text-sm text-muted-foreground">
          {notConfigured
            ? "Mission Control looks on the rig PC for NINA, ASCOM Alpaca and INDI and sets up what it finds."
            : status.control.state === "offline"
              ? status.control.detail
              : ""}
        </Text>
      </View>
      <View className="flex-row flex-wrap gap-2">
        {notConfigured ? (
          <Button disabled={busy} onPress={() => void autoDetect()}>
            <Sparkles size={14} color="#18181b" />
            <Text>{busy ? "Looking…" : "Find my equipment"}</Text>
          </Button>
        ) : status.provider === "nina" ? (
          <>
            <Button disabled={busy} onPress={() => void startNina()}>
              <Play size={14} color="#18181b" />
              <Text>{busy ? "Starting NINA…" : "Start NINA"}</Text>
            </Button>
            <Button
              variant="outline"
              disabled={busy}
              onPress={() =>
                void client
                  ?.profiles(activeRigId)
                  .then((res) => setProfiles(res.profiles))
                  .catch(() => setProfiles([]))
              }
            >
              <Text>Pick a profile</Text>
            </Button>
          </>
        ) : null}
        <Button variant="ghost" disabled={busy} onPress={onConfigure}>
          <Text>Set up by hand</Text>
        </Button>
      </View>
      {profiles ? (
        <View className="flex-row flex-wrap gap-2">
          {profiles.length === 0 ? (
            <Text className="text-xs text-muted-foreground">No NINA profiles on this PC.</Text>
          ) : (
            profiles.map((profile) => (
              <Button key={profile.id} variant="secondary" size="sm" onPress={() => void startNina(profile.id)}>
                <Text>{profile.name}</Text>
              </Button>
            ))
          )}
        </View>
      ) : null}
      {notes.map((note) => (
        <Alert key={note} variant="warning">
          <AlertDescription>{note}</AlertDescription>
        </Alert>
      ))}
    </View>
  );
}
