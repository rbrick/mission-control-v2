import type { DiscoveryClient } from "@discovery/protocol/client";
import { rigSession, type ObservatorySettings, type RigConfig } from "@discovery/protocol/settings";
import { SlidersHorizontal } from "lucide-react-native";
import * as React from "react";
import { View } from "react-native";

import { Alert, AlertDescription } from "../../components/ui/alert";
import { Button } from "../../components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../../components/ui/card";
import { Text } from "../../components/ui/text";
import { parseRigSessionDraft, rigSessionDraft, RigSessionFields, type RigSessionDraft } from "./RigSessionFields";

const errorText = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));

/**
 * Always-visible session & imaging configuration card for a rig: startup/teardown mount
 * positions, cooling, altitude floor, dithering, default exposure, guiding/focus/center
 * toggles, and filter wheel role labels.
 */
export function RigSessionCard({
  client,
  config,
  rig,
  isEkos,
  filters,
  onSaved,
  headerRight,
}: {
  readonly client: DiscoveryClient;
  readonly config: ObservatorySettings;
  readonly rig: RigConfig;
  readonly isEkos: boolean;
  readonly filters?: ReadonlyArray<string> | undefined;
  readonly onSaved?: (() => Promise<void> | void) | undefined;
  readonly headerRight?: React.ReactNode;
}) {
  const savedSession = React.useMemo(() => rigSession(rig), [rig]);
  const savedKey = React.useMemo(() => `${rig.id}:${JSON.stringify(savedSession)}`, [rig.id, savedSession]);
  const [draft, setDraft] = React.useState<RigSessionDraft>(() => rigSessionDraft(savedSession));
  const [dirty, setDirty] = React.useState(false);
  const [saving, setSaving] = React.useState(false);
  const [feedback, setFeedback] = React.useState<{ readonly ok: boolean; readonly text: string } | null>(null);
  const lastRigId = React.useRef(rig.id);
  const lastSavedKey = React.useRef(savedKey);

  // Sync draft when switching rigs, or when the rig's saved session changes externally (e.g. via agent).
  React.useEffect(() => {
    if (lastRigId.current !== rig.id) {
      lastRigId.current = rig.id;
      lastSavedKey.current = savedKey;
      setDraft(rigSessionDraft(savedSession));
      setDirty(false);
      setFeedback(null);
    } else if (lastSavedKey.current !== savedKey && !dirty) {
      lastSavedKey.current = savedKey;
      setDraft(rigSessionDraft(savedSession));
    }
  }, [rig.id, savedKey, savedSession, dirty]);

  const supportsSession = rig.provider === "nina" || rig.provider === "indi";
  const ekosMode = isEkos || rig.provider === "indi";

  const handleChange = (next: RigSessionDraft) => {
    setDraft(next);
    setDirty(true);
    if (feedback) setFeedback(null);
  };

  const handleReset = () => {
    setDraft(rigSessionDraft(savedSession));
    setDirty(false);
    setFeedback(null);
  };

  const handleSave = async () => {
    if (!supportsSession) return;
    const parsed = parseRigSessionDraft(draft);
    if (!parsed.ok) {
      setFeedback({ ok: false, text: parsed.error });
      return;
    }
    setSaving(true);
    setFeedback(null);
    try {
      const nextRig: RigConfig =
        rig.provider === "nina"
          ? { ...rig, session: parsed.session }
          : rig.provider === "indi"
            ? { ...rig, session: parsed.session }
            : rig;
      await client.patchConfig({
        rigs: config.rigs.map((item) => (item.id === rig.id ? nextRig : item)),
      });
      setDirty(false);
      setFeedback({ ok: true, text: `Saved session settings for ${rig.name}.` });
      await onSaved?.();
    } catch (cause) {
      setFeedback({ ok: false, text: errorText(cause) });
    } finally {
      setSaving(false);
    }
  };

  return (
    <Card>
      <CardHeader className="pb-3">
        <View className="flex-row flex-wrap items-center justify-between gap-2">
          <View className="min-w-0 flex-1 gap-0.5">
            <View className="flex-row items-center gap-2">
              <SlidersHorizontal size={16} color="#a1a1aa" />
              <CardTitle>Session &amp; Imaging Settings</CardTitle>
            </View>
            <CardDescription>
              {!supportsSession
                ? "Session automation settings apply to NINA and INDI/Ekos sequencers."
                : ekosMode
                  ? "Cooling and dithering apply to the capture queue. Target waits, alignment, focus, and guiding apply in Scheduler mode. Set startup and shutdown procedures in Ekos."
                  : "Every sequence built for this rig connects, waits until safe, positions the mount, opens and disconnects the flat panel and cools before imaging, then reconnects, closes, and disconnects the flat panel and shuts down the same way. Steps for equipment NINA doesn't have are skipped."}
            </CardDescription>
          </View>
          {headerRight}
        </View>
      </CardHeader>
      {supportsSession ? (
        <CardContent className="gap-3">
          {feedback ? (
            <Alert variant={feedback.ok ? "default" : "destructive"}>
              <AlertDescription>{feedback.text}</AlertDescription>
            </Alert>
          ) : null}
          <RigSessionFields
            draft={draft}
            onChange={handleChange}
            filters={filters}
            ekos={ekosMode}
            showHeader={false}
          />
          <View className="flex-row items-center justify-end gap-2 border-t border-border pt-3">
            {dirty ? (
              <Button variant="ghost" size="sm" disabled={saving} onPress={handleReset}>
                <Text>Reset</Text>
              </Button>
            ) : null}
            <Button size="sm" disabled={saving || !dirty} onPress={() => void handleSave()}>
              <Text>{saving ? "Saving…" : "Save settings"}</Text>
            </Button>
          </View>
        </CardContent>
      ) : null}
    </Card>
  );
}
