import type { FilterRole, MountPosition, RigSessionConfig } from "@discovery/protocol/settings";
import * as React from "react";
import { View } from "react-native";

import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { Label } from "../../components/ui/label";
import { Switch } from "../../components/ui/switch";
import { Text } from "../../components/ui/text";

/** Text inputs for the numeric settings, kept as typed until the form saves. */
export interface RigSessionDraft {
  readonly session: RigSessionConfig;
  readonly coolToC: string;
  readonly minAltitudeDeg: string;
  readonly ditherEvery: string;
  readonly exposureSec: string;
}

export function rigSessionDraft(session: RigSessionConfig): RigSessionDraft {
  return {
    session,
    coolToC: session.coolToC === undefined || session.coolToC === null ? "" : String(session.coolToC),
    minAltitudeDeg: String(session.minAltitudeDeg),
    ditherEvery: String(session.ditherEvery),
    exposureSec: String(session.exposureSec),
  };
}

const wholeNumber = (raw: string, min: number, max: number) => {
  const n = Number(raw.trim());
  return raw.trim() !== "" && Number.isInteger(n) && n >= min && n <= max ? n : null;
};

/** The saved settings, or what's wrong with them. A blank cooling temperature turns cooling off. */
export function parseRigSessionDraft(
  draft: RigSessionDraft,
): { readonly ok: true; readonly session: RigSessionConfig } | { readonly ok: false; readonly error: string } {
  const coolToC = draft.coolToC.trim() === "" ? null : wholeNumber(draft.coolToC, -50, 30);
  if (coolToC === null && draft.coolToC.trim() !== "") {
    return { ok: false, error: "Cool to must be a whole number from -50 to 30 °C, or blank for no cooling." };
  }
  const minAltitudeDeg = wholeNumber(draft.minAltitudeDeg, 0, 90);
  if (minAltitudeDeg === null) return { ok: false, error: "Minimum altitude must be a whole number from 0 to 90°." };
  const ditherEvery = wholeNumber(draft.ditherEvery, 0, 1000);
  if (ditherEvery === null) return { ok: false, error: "Dither every must be a whole number of frames; 0 turns it off." };
  const exposureSec = wholeNumber(draft.exposureSec, 1, 3600);
  if (exposureSec === null) return { ok: false, error: "Default exposure must be a whole number of seconds from 1 to 3600." };
  return {
    ok: true,
    session: { ...draft.session, coolToC, minAltitudeDeg, ditherEvery, exposureSec },
  };
}

const POSITIONS: ReadonlyArray<{ readonly value: MountPosition; readonly label: string }> = [
  { value: "home", label: "Find home" },
  { value: "park", label: "Park" },
  { value: "none", label: "Leave" },
];

function PositionPicker({
  label,
  value,
  onChange,
}: {
  readonly label: string;
  readonly value: MountPosition;
  readonly onChange: (next: MountPosition) => void;
}) {
  return (
    <View className="gap-1">
      <Label>{label}</Label>
      <View className="flex-row gap-1">
        {POSITIONS.map((option) => (
          <Button
            key={option.value}
            size="sm"
            variant={value === option.value ? "default" : "outline"}
            onPress={() => onChange(option.value)}
          >
            <Text>{option.label}</Text>
          </Button>
        ))}
      </View>
    </View>
  );
}

function NumberField({
  label,
  value,
  placeholder,
  onChange,
}: {
  readonly label: string;
  readonly value: string;
  readonly placeholder?: string;
  readonly onChange: (next: string) => void;
}) {
  return (
    <View className="min-w-28 flex-1 gap-1">
      <Label>{label}</Label>
      <Input value={value} onChangeText={onChange} placeholder={placeholder} keyboardType="numbers-and-punctuation" />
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

/**
 * How every night on the rig runs. Sequences built for it always follow these, and skip steps
 * for equipment NINA's profile doesn't have (no flat panel, no safety monitor, and so on).
 */
export function RigSessionFields({
  draft,
  onChange,
  filters = [],
  ekos = false,
  showHeader = true,
}: {
  readonly draft: RigSessionDraft;
  readonly ekos?: boolean;
  readonly showHeader?: boolean;
  readonly onChange: (next: RigSessionDraft) => void;
  /** The rig's filter names, when its wheel is connected. */
  readonly filters?: ReadonlyArray<string>;
}) {
  const { session } = draft;
  const setSession = <K extends keyof RigSessionConfig>(key: K, value: RigSessionConfig[K]) =>
    onChange({ ...draft, session: { ...session, [key]: value } });
  const setText = (key: "coolToC" | "minAltitudeDeg" | "ditherEvery" | "exposureSec", value: string) =>
    onChange({ ...draft, [key]: value });

  return (
    <View className={showHeader ? "gap-3 border-t border-border pt-3" : "gap-3"}>
      {showHeader ? (
        <View className="gap-0.5">
          <Text className="text-sm font-semibold">Session</Text>
          <Text className="text-xs text-muted-foreground">
            {ekos
              ? "Cooling and dithering apply to the capture queue. Target waits, alignment, focus, and guiding apply in Scheduler mode. Set startup and shutdown procedures in Ekos."
              : "Every sequence on this rig connects, waits until safe, positions the mount, opens and disconnects the flat panel and cools before imaging, then reconnects, closes, and disconnects the flat panel and shuts down the same way. Steps for equipment NINA doesn't have are skipped."}
          </Text>
        </View>
      ) : null}
      {ekos ? null : (
        <View className="flex-row flex-wrap gap-4">
          <PositionPicker
            label="At start"
            value={session.startPosition}
            onChange={(v) => setSession("startPosition", v)}
          />
          <PositionPicker
            label="At end and when unsafe"
            value={session.endPosition}
            onChange={(v) => setSession("endPosition", v)}
          />
        </View>
      )}
      <View className="flex-row flex-wrap gap-2">
        <NumberField
          label="Cool to (°C)"
          value={draft.coolToC}
          placeholder="No cooling"
          onChange={(v) => setText("coolToC", v)}
        />
        <NumberField
          label="Min altitude (°)"
          value={draft.minAltitudeDeg}
          onChange={(v) => setText("minAltitudeDeg", v)}
        />
        <NumberField
          label="Dither every (frames)"
          value={draft.ditherEvery}
          onChange={(v) => setText("ditherEvery", v)}
        />
        <NumberField
          label="Default exposure (s)"
          value={draft.exposureSec}
          onChange={(v) => setText("exposureSec", v)}
        />
      </View>
      <View className="flex-row flex-wrap gap-x-5 gap-y-2">
        {ekos ? null : (
          <>
            <Toggle label="Warm camera at end" checked={session.warmAtEnd} onChange={(v) => setSession("warmAtEnd", v)} />
            <Toggle
              label="Disconnect equipment at end"
              checked={session.disconnectAtEnd}
              onChange={(v) => setSession("disconnectAtEnd", v)}
            />
          </>
        )}
        <Toggle
          label="Wait for astronomical dark"
          checked={session.waitForDark}
          onChange={(v) => setSession("waitForDark", v)}
        />
        <Toggle
          label="Wait for target to rise"
          checked={session.waitForTarget}
          onChange={(v) => setSession("waitForTarget", v)}
        />
        <Toggle label="Plate-solve & center" checked={session.center} onChange={(v) => setSession("center", v)} />
        <Toggle label="Autofocus" checked={session.autofocus} onChange={(v) => setSession("autofocus", v)} />
        <Toggle label="Guide" checked={session.guide} onChange={(v) => setSession("guide", v)} />
      </View>
      {ekos || session.guide ? null : (
        <Text className="text-xs text-muted-foreground">
          Guiding off: no guiding or dithering, for an imaging-only NINA next to one that guides.
        </Text>
      )}
      <View className="gap-1.5 border-t border-border pt-3">
        <Text className="text-sm font-semibold">Filters</Text>
        <FilterLabelsFields
          filters={filters.length > 0 ? filters : (session.knownFilters ?? [])}
          labels={session.filterRoles ?? {}}
          onChange={(next) => setSession("filterRoles", next)}
        />
      </View>
    </View>
  );
}

const ROLE_OPTIONS: ReadonlyArray<{ readonly value: FilterRole; readonly label: string }> = [
  { value: "luminance", label: "L" },
  { value: "red", label: "R" },
  { value: "green", label: "G" },
  { value: "blue", label: "B" },
  { value: "ha", label: "Ha" },
  { value: "oiii", label: "OIII" },
  { value: "sii", label: "SII" },
  { value: "dualBand", label: "Dual-band" },
  { value: "broadband", label: "Broadband" },
  { value: "dark", label: "Dark" },
  { value: "other", label: "Other" },
];

/**
 * Labels filters whose names don't say what they are, so filter-set suggestions and the
 * luminance-weighted split know which is which. "Auto" goes by the name.
 */
export function FilterLabelsFields({
  filters,
  labels,
  onChange,
}: {
  readonly filters: ReadonlyArray<string>;
  readonly labels: Readonly<Record<string, FilterRole>>;
  readonly onChange: (next: Record<string, FilterRole>) => void;
}) {
  const names = [...new Set([...filters, ...Object.keys(labels)])];
  if (names.length === 0) {
    return (
      <Text className="text-xs text-muted-foreground">
        Connect the filter wheel to label its filters.
      </Text>
    );
  }
  const set = (name: string, role: FilterRole | undefined) => {
    const next = { ...labels };
    if (role === undefined) delete next[name];
    else next[name] = role;
    onChange(next);
  };
  return (
    <View className="gap-2">
      <Text className="text-xs text-muted-foreground">
        Label filters whose names don't say what they are. Auto goes by the name.
      </Text>
      {names.map((name) => (
        <View key={name} className="flex-row flex-wrap items-center gap-1">
          <Text className="w-24 text-sm" numberOfLines={1}>
            {name}
          </Text>
          <Button size="sm" variant={labels[name] === undefined ? "default" : "outline"} onPress={() => set(name, undefined)}>
            <Text>Auto</Text>
          </Button>
          {ROLE_OPTIONS.map((option) => (
            <Button
              key={option.value}
              size="sm"
              variant={labels[name] === option.value ? "default" : "outline"}
              onPress={() => set(name, option.value)}
            >
              <Text>{option.label}</Text>
            </Button>
          ))}
        </View>
      ))}
    </View>
  );
}
