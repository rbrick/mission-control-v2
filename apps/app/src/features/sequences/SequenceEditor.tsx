import {
  DEFAULT_RIG_SESSION,
  type ObservatorySequence,
  type RigSessionConfig,
} from "@mission-control/protocol/settings";
import { Plus, Trash2 } from "lucide-react-native";
import * as React from "react";
import { View } from "react-native";

import { Alert, AlertDescription } from "../../components/ui/alert";
import { Button } from "../../components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../../components/ui/card";
import { Input } from "../../components/ui/input";
import { Label } from "../../components/ui/label";
import { Text } from "../../components/ui/text";
import { FramingView } from "../framing/FramingView";
import { TonightPanel } from "./TonightPanel";
import {
  emptyExposureRowDraft,
  formatSequenceDraftError,
  parseSequenceDraft,
  type ExposureRowDraft,
  type SequenceDraft,
} from "./sequenceDraft";

function Field({
  label,
  value,
  onChange,
  placeholder,
  className,
}: {
  readonly label: string;
  readonly value: string;
  readonly onChange: (next: string) => void;
  readonly placeholder?: string;
  readonly className?: string;
}) {
  return (
    <View className={className ?? "min-w-28 flex-1 gap-1"}>
      <Label>{label}</Label>
      <Input value={value} onChangeText={onChange} placeholder={placeholder} />
    </View>
  );
}

/** Creates or edits a saved sequence; "Save" stores it on the node, "Save & load" also hands it to the sequencer. */
export function SequenceEditor({
  initial,
  editingName,
  existingNames,
  filters,
  session = DEFAULT_RIG_SESSION,
  canLoad,
  onSave,
  onCancel,
}: {
  readonly initial: SequenceDraft;
  readonly editingName?: string | undefined;
  readonly existingNames: ReadonlyArray<string>;
  readonly filters: ReadonlyArray<string>;
  /** The rig's session settings, shown as the defaults the overrides fall back to. */
  readonly session?: RigSessionConfig | undefined;
  readonly canLoad: boolean;
  readonly onSave: (sequence: ObservatorySequence, load: boolean) => Promise<void>;
  readonly onCancel: () => void;
}) {
  const [draft, setDraft] = React.useState(initial);
  const [error, setError] = React.useState<string | null>(null);
  const [saving, setSaving] = React.useState(false);
  const rowCounter = React.useRef(initial.exposures.length);

  const set = <K extends keyof SequenceDraft>(key: K, value: SequenceDraft[K]) =>
    setDraft((prev) => ({ ...prev, [key]: value }));
  const setRow = (id: string, patch: Partial<ExposureRowDraft>) =>
    set(
      "exposures",
      draft.exposures.map((row) => (row.id === id ? { ...row, ...patch } : row)),
    );

  const raDeg = Number(draft.raDeg);
  const decDeg = Number(draft.decDeg);
  const framing =
    draft.raDeg.trim() !== "" && draft.decDeg.trim() !== "" && Number.isFinite(raDeg + decDeg)
      ? {
          targetName: draft.targetName,
          raDeg,
          decDeg,
          positionAngleDeg: Number(draft.positionAngleDeg) || 0,
        }
      : null;

  const minAltitudeNumber = Number(draft.minAltitudeDeg);
  const minAltitudeOverride =
    draft.minAltitudeDeg.trim() !== "" && Number.isFinite(minAltitudeNumber) ? minAltitudeNumber : undefined;

  const save = async (load: boolean) => {
    const parsed = parseSequenceDraft(draft, existingNames, editingName);
    if (!parsed.ok) {
      setError(formatSequenceDraftError(parsed.error));
      return;
    }
    setError(null);
    setSaving(true);
    try {
      await onSave(parsed.sequence, load);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Card>
      <CardHeader className="pb-3">
        <CardTitle>{editingName ? `Edit ${editingName}` : "New sequence"}</CardTitle>
        <CardDescription>
          Frame the target and set exposures per filter.
        </CardDescription>
      </CardHeader>
      <CardContent className="gap-4">
        <View className="flex-row flex-wrap gap-2">
          <Field
            label="Sequence name"
            value={draft.name}
            onChange={(v) => set("name", v)}
            placeholder="M42 LRGB"
          />
          <Field
            label="Target name"
            value={draft.targetName}
            onChange={(v) => set("targetName", v)}
            placeholder="M42"
          />
        </View>

        <FramingView
          value={framing}
          onChange={(next) =>
            setDraft((prev) => ({
              ...prev,
              targetName: next.targetName ?? prev.targetName,
              name: prev.name || (next.targetName ?? ""),
              raDeg: next.raDeg.toFixed(5),
              decDeg: next.decDeg.toFixed(5),
              positionAngleDeg: String(Math.round(next.positionAngleDeg)),
            }))
          }
        />
        <View className="flex-row flex-wrap gap-2">
          <Field label="RA (°)" value={draft.raDeg} onChange={(v) => set("raDeg", v)} />
          <Field label="Dec (°)" value={draft.decDeg} onChange={(v) => set("decDeg", v)} />
          <Field
            label="Rotation (°)"
            value={draft.positionAngleDeg}
            onChange={(v) => set("positionAngleDeg", v)}
          />
        </View>

        <TonightPanel
          targetName={draft.targetName}
          raDeg={framing ? framing.raDeg : null}
          decDeg={framing ? framing.decDeg : null}
          minAltitudeDeg={minAltitudeOverride}
          onApply={(rows) =>
            set(
              "exposures",
              rows.map((row) => {
                rowCounter.current += 1;
                return {
                  ...emptyExposureRowDraft(row.filter, `row-${rowCounter.current}`, row.exposureSec),
                  count: String(row.count),
                };
              }),
            )
          }
        />

        <View className="gap-2">
          <Text className="text-sm font-semibold">Exposures</Text>
          {draft.exposures.map((row) => (
            <View key={row.id} className="flex-row flex-wrap items-end gap-2">
              <Field
                label="Filter"
                value={row.filter}
                onChange={(v) => setRow(row.id, { filter: v })}
                placeholder={filters[0] ?? "L"}
              />
              <Field
                label="Seconds"
                value={row.exposureSec}
                onChange={(v) => setRow(row.id, { exposureSec: v })}
              />
              <Field label="Count" value={row.count} onChange={(v) => setRow(row.id, { count: v })} />
              <Field
                label="Gain"
                value={row.gain}
                onChange={(v) => setRow(row.id, { gain: v })}
                placeholder="default"
              />
              <Field
                label="Bin"
                value={row.binning}
                onChange={(v) => setRow(row.id, { binning: v })}
                placeholder="1"
              />
              <Button
                variant="ghost"
                size="icon"
                disabled={draft.exposures.length === 1}
                onPress={() =>
                  set(
                    "exposures",
                    draft.exposures.filter((candidate) => candidate.id !== row.id),
                  )
                }
              >
                <Trash2 size={14} color="#a1a1aa" />
              </Button>
            </View>
          ))}
          {filters.length > 0 ? (
            <View className="flex-row flex-wrap items-center gap-1">
              <Text className="text-xs text-muted-foreground">Rig filters:</Text>
              {filters.map((filter) => (
                <Button
                  key={filter}
                  variant="secondary"
                  size="sm"
                  onPress={() => {
                    rowCounter.current += 1;
                    set("exposures", [
                      ...draft.exposures,
                      emptyExposureRowDraft(filter, `row-${rowCounter.current}`, session.exposureSec),
                    ]);
                  }}
                >
                  <Plus size={12} color="#a1a1aa" />
                  <Text>{filter}</Text>
                </Button>
              ))}
            </View>
          ) : (
            <Button
              variant="outline"
              size="sm"
              className="self-start"
              onPress={() => {
                rowCounter.current += 1;
                set("exposures", [
                  ...draft.exposures,
                  emptyExposureRowDraft("", `row-${rowCounter.current}`, session.exposureSec),
                ]);
              }}
            >
              <Plus size={12} color="#a1a1aa" />
              <Text>Add exposure</Text>
            </Button>
          )}
        </View>

        <View className="flex-row flex-wrap gap-2">
          <Field
            label="Dither every (frames)"
            value={draft.ditherEvery}
            onChange={(v) => set("ditherEvery", v)}
            placeholder={`Rig: ${session.guide && session.ditherEvery > 0 ? session.ditherEvery : "off"}`}
          />
          <Field
            label="Min altitude (°)"
            value={draft.minAltitudeDeg}
            onChange={(v) => set("minAltitudeDeg", v)}
            placeholder={`Rig: ${session.waitForTarget ? session.minAltitudeDeg : "none"}`}
          />
        </View>
        <Text className="text-xs text-muted-foreground">
          Startup, waiting for darkness, cooling, guiding and teardown come from the rig's session
          settings, so every target runs the same way. Change them under Providers.
        </Text>

        {error ? (
          <Alert variant="destructive">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        ) : null}
        <View className="flex-row flex-wrap justify-end gap-2">
          <Button variant="ghost" disabled={saving} onPress={onCancel}>
            <Text>Cancel</Text>
          </Button>
          <Button variant="outline" disabled={saving} onPress={() => void save(false)}>
            <Text>Save</Text>
          </Button>
          {canLoad ? (
            <Button disabled={saving} onPress={() => void save(true)}>
              <Text>Save & load</Text>
            </Button>
          ) : null}
        </View>
      </CardContent>
    </Card>
  );
}
