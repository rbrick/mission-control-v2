import type {
  ObservatorySequence,
  ObservatorySessionStep,
} from "@mission-control/protocol/settings";
import { ArrowDown, ArrowUp, Plus, Trash2, X } from "lucide-react-native";
import * as React from "react";
import { View } from "react-native";

import { Alert, AlertDescription } from "../../components/ui/alert";
import { Button } from "../../components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../../components/ui/card";
import { Input } from "../../components/ui/input";
import { Label } from "../../components/ui/label";
import { Switch } from "../../components/ui/switch";
import { Text } from "../../components/ui/text";
import { FramingView } from "../framing/FramingView";
import {
  emptyExposureRowDraft,
  formatSequenceDraftError,
  moveSessionStep,
  OBSERVATORY_SESSION_STEPS,
  parseSequenceDraft,
  SESSION_STEP_LABELS,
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

function Toggle({
  label,
  checked,
  onChange,
}: {
  readonly label: string;
  readonly checked: boolean;
  readonly onChange: (next: boolean) => void;
}) {
  return (
    <View className="flex-row items-center gap-2">
      <Switch checked={checked} onCheckedChange={onChange} />
      <Text className="text-sm">{label}</Text>
    </View>
  );
}

function StepListEditor({
  title,
  hint,
  steps,
  onChange,
}: {
  readonly title: string;
  readonly hint?: string;
  readonly steps: ReadonlyArray<ObservatorySessionStep>;
  readonly onChange: (next: ReadonlyArray<ObservatorySessionStep>) => void;
}) {
  const [adding, setAdding] = React.useState(false);
  return (
    <View className="min-w-64 flex-1 gap-1.5 rounded-lg border border-border bg-muted/20 p-2.5">
      <View className="flex-row items-center justify-between gap-2">
        <Text className="text-xs font-semibold">{title}</Text>
        <Button variant="outline" size="sm" onPress={() => setAdding((prev) => !prev)}>
          {adding ? <X size={12} color="#a1a1aa" /> : <Plus size={12} color="#a1a1aa" />}
          <Text>{adding ? "Done" : "Add step"}</Text>
        </Button>
      </View>
      {hint ? <Text className="text-xs text-muted-foreground">{hint}</Text> : null}
      {adding ? (
        <View className="flex-row flex-wrap gap-1">
          {OBSERVATORY_SESSION_STEPS.map((step) => (
            <Button key={step} variant="secondary" size="sm" onPress={() => onChange([...steps, step])}>
              <Text>{SESSION_STEP_LABELS[step]}</Text>
            </Button>
          ))}
        </View>
      ) : null}
      {steps.length === 0 ? (
        <Text className="text-xs text-muted-foreground">Uses default steps.</Text>
      ) : (
        steps.map((step, index) => (
          <View
            // Steps can repeat, so the position is part of the key.
            key={`${step}-${index}`}
            className="flex-row items-center gap-1 rounded bg-background/60 px-2 py-1"
          >
            <Text className="w-5 font-mono text-xs text-muted-foreground">{`${index + 1}.`}</Text>
            <Text className="flex-1 text-xs" numberOfLines={1}>
              {SESSION_STEP_LABELS[step]}
            </Text>
            <Button
              variant="ghost"
              size="icon"
              disabled={index === 0}
              onPress={() => onChange(moveSessionStep(steps, index, -1))}
            >
              <ArrowUp size={12} color="#a1a1aa" />
            </Button>
            <Button
              variant="ghost"
              size="icon"
              disabled={index === steps.length - 1}
              onPress={() => onChange(moveSessionStep(steps, index, 1))}
            >
              <ArrowDown size={12} color="#a1a1aa" />
            </Button>
            <Button
              variant="ghost"
              size="icon"
              onPress={() => onChange(steps.filter((_, i) => i !== index))}
            >
              <Trash2 size={12} color="#a1a1aa" />
            </Button>
          </View>
        ))
      )}
    </View>
  );
}

/** Creates or edits a saved sequence; "Save" stores it on the node, "Save & load" also hands it to the sequencer. */
export function SequenceEditor({
  initial,
  editingName,
  existingNames,
  filters,
  canLoad,
  onSave,
  onCancel,
}: {
  readonly initial: SequenceDraft;
  readonly editingName?: string | undefined;
  readonly existingNames: ReadonlyArray<string>;
  readonly filters: ReadonlyArray<string>;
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
          Frame the target, set exposures per filter, and choose how the night starts and ends.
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
                      emptyExposureRowDraft(filter, `row-${rowCounter.current}`),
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
                  emptyExposureRowDraft("", `row-${rowCounter.current}`),
                ]);
              }}
            >
              <Plus size={12} color="#a1a1aa" />
              <Text>Add exposure</Text>
            </Button>
          )}
        </View>

        <View className="flex-row flex-wrap gap-2">
          <Field label="Cool to (°C)" value={draft.coolToC} onChange={(v) => set("coolToC", v)} />
          <Field
            label="Dither every (frames)"
            value={draft.ditherEvery}
            onChange={(v) => set("ditherEvery", v)}
          />
          <Field
            label="Min altitude (°)"
            value={draft.minAltitudeDeg}
            onChange={(v) => set("minAltitudeDeg", v)}
          />
          <Field
            label="Dawn offset (min)"
            value={draft.dawnOffsetMin}
            onChange={(v) => set("dawnOffsetMin", v)}
          />
        </View>
        <View className="flex-row flex-wrap gap-x-5 gap-y-2">
          <Toggle label="Autofocus" checked={draft.autofocus} onChange={(v) => set("autofocus", v)} />
          <Toggle label="Plate-solve & center" checked={draft.center} onChange={(v) => set("center", v)} />
          <Toggle label="Guide" checked={draft.guide} onChange={(v) => set("guide", v)} />
          <Toggle label="Wait for dusk" checked={draft.waitForDusk} onChange={(v) => set("waitForDusk", v)} />
          <Toggle label="Park at end" checked={draft.park} onChange={(v) => set("park", v)} />
        </View>

        <View className="flex-row flex-wrap gap-2">
          <StepListEditor title="Startup" steps={draft.startup} onChange={(v) => set("startup", v)} />
          <StepListEditor
            title="If unsafe"
            hint="Needs Sequencer Powerups in NINA. When the roof closes these run, then once it's safe the rig undoes them, re-centers and keeps imaging."
            steps={draft.onUnsafe}
            onChange={(v) => set("onUnsafe", v)}
          />
          <StepListEditor title="Teardown" steps={draft.teardown} onChange={(v) => set("teardown", v)} />
        </View>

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
