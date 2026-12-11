import { rigSession, type RigConfig } from "@discovery/protocol/settings";
import * as React from "react";
import { View } from "react-native";

import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { Label } from "../../components/ui/label";
import { Switch } from "../../components/ui/switch";
import { Text } from "../../components/ui/text";
import { parseRigSessionDraft, rigSessionDraft, RigSessionFields } from "./RigSessionFields";

function Field({
  label,
  value,
  onChange,
  editable = true,
}: {
  readonly label: string;
  readonly value: string;
  readonly onChange: (next: string) => void;
  readonly editable?: boolean;
}) {
  return (
    <View className="min-w-32 flex-1 gap-1">
      <Label>{label}</Label>
      <Input value={value} onChangeText={onChange} autoCapitalize="none" editable={editable} />
    </View>
  );
}

const parsePort = (raw: string) => {
  const port = Number(raw.trim());
  return Number.isInteger(port) && port >= 1 && port <= 65_535 ? port : null;
};

/** Edits a configured rig in place; the id stays fixed because sequences and clients refer to it. */
export function RigEditForm({
  rig,
  isDefault,
  isEkos,
  filters,
  busy,
  onSave,
  onCancel,
}: {
  readonly rig: RigConfig;
  readonly isDefault: boolean;
  readonly isEkos: boolean;
  /** The rig's filter names, when its wheel is connected, for labeling them. */
  readonly filters?: ReadonlyArray<string>;
  readonly busy: boolean;
  readonly onSave: (rig: RigConfig, makeDefault: boolean) => void;
  readonly onCancel: () => void;
}) {
  const [name, setName] = React.useState(rig.name);
  const [host, setHost] = React.useState(rig.provider === "nina" || rig.provider === "indi" ? rig.host : "");
  const [port, setPort] = React.useState(rig.provider === "nina" || rig.provider === "indi" ? String(rig.port) : "");
  const [failPercent, setFailPercent] = React.useState(rig.provider === "simulator" ? String(rig.failPercent) : "0");
  const [baseUrl, setBaseUrl] = React.useState(rig.provider === "ascom" ? rig.baseUrl : "");
  const [profileId, setProfileId] = React.useState(rig.provider === "nina" ? rig.profileId : "");
  const [executablePath] = React.useState(
    rig.provider === "nina" ? rig.executablePath : "",
  );
  const [autoStart, setAutoStart] = React.useState(rig.provider === "nina" ? rig.autoStart : false);
  const [sessionDraft, setSessionDraft] = React.useState(() => rigSessionDraft(rigSession(rig)));
  const [makeDefault, setMakeDefault] = React.useState(isDefault);
  const [error, setError] = React.useState<string | null>(null);

  const save = () => {
    const trimmedName = name.trim();
    if (!trimmedName) return setError("Enter a name.");
    if (rig.provider === "ascom") {
      if (!/^https?:\/\//.test(baseUrl.trim())) return setError("Enter an http:// Alpaca URL.");
      return onSave({ ...rig, name: trimmedName, baseUrl: baseUrl.trim() }, makeDefault);
    }
    if (rig.provider === "simulator") {
      const percent = Number(failPercent.trim());
      if (!Number.isInteger(percent) || percent < 0 || percent > 100) return setError("Enter a failure rate from 0 to 100.");
      return onSave({ ...rig, name: trimmedName, failPercent: percent }, makeDefault);
    }
    const nextPort = parsePort(port);
    if (!host.trim() || nextPort === null) return setError("Enter a host and a port from 1 to 65535.");
    const endpoint = { name: trimmedName, host: host.trim(), port: nextPort };
    if (rig.provider === "indi" && !isEkos) return onSave({ ...rig, ...endpoint }, makeDefault);
    const parsedSession = parseRigSessionDraft(sessionDraft);
    if (!parsedSession.ok) return setError(parsedSession.error);
    if (rig.provider === "indi") {
      return onSave({ ...rig, ...endpoint, session: parsedSession.session }, makeDefault);
    }
    onSave(
      {
        ...rig,
        ...endpoint,
        profileId: profileId.trim(),
        executablePath: executablePath.trim(),
        autoStart,
        session: parsedSession.session,
      },
      makeDefault,
    );
  };

  return (
    <View className="gap-3 rounded-lg border border-border bg-muted/20 p-3">
      <View className="flex-row flex-wrap gap-2">
        <Field label="Name" value={name} onChange={setName} />
        {rig.provider === "ascom" ? (
          <Field label="Alpaca URL" value={baseUrl} onChange={setBaseUrl} />
        ) : rig.provider === "simulator" ? (
          <Field label="Failing commands (%)" value={failPercent} onChange={setFailPercent} />
        ) : (
          <>
            <Field label="Host" value={host} onChange={setHost} />
            <Field label="Port" value={port} onChange={setPort} />
          </>
        )}
      </View>
      {rig.provider === "nina" ? (
        <View className="gap-1">
          <View className="flex-row flex-wrap gap-2">
            <Field label="Profile id" value={profileId} onChange={setProfileId} />
            <Field label="NINA.exe path" value={executablePath} onChange={() => undefined} editable={false} />
          </View>
          <Text className="text-xs text-muted-foreground">
            Custom NINA.exe paths are edited locally in config.json on the rig PC.
          </Text>
        </View>
      ) : null}
      <View className="flex-row flex-wrap gap-x-5 gap-y-2">
        {rig.provider === "nina" ? (
          <View className="flex-row items-center gap-2">
            <Switch checked={autoStart} onCheckedChange={setAutoStart} />
            <Text className="text-sm">Start NINA when needed</Text>
          </View>
        ) : null}
        <View className="flex-row items-center gap-2">
          <Switch checked={makeDefault} disabled={isDefault} onCheckedChange={setMakeDefault} />
          <Text className="text-sm">Default rig</Text>
        </View>
      </View>
      {rig.provider === "nina" || isEkos ? (
        <RigSessionFields draft={sessionDraft} onChange={setSessionDraft} filters={filters} ekos={isEkos} />
      ) : null}
      {error ? <Text className="text-xs text-destructive">{error}</Text> : null}
      <View className="flex-row justify-end gap-2">
        <Button variant="ghost" size="sm" disabled={busy} onPress={onCancel}>
          <Text>Cancel</Text>
        </Button>
        <Button size="sm" disabled={busy} onPress={save}>
          <Text>Save</Text>
        </Button>
      </View>
    </View>
  );
}
