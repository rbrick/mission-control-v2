import { ImageOff, Plus, WifiOff } from "lucide-react-native";
import * as React from "react";
import { ActivityIndicator, Image, Platform, Pressable, View } from "react-native";

import { StatusPill } from "../../components/StatusPill";
import { Alert, AlertDescription } from "../../components/ui/alert";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { Text } from "../../components/ui/text";
import { ago, currentTarget, rigActivity } from "../../lib/rigStatus";
import { useNode } from "../../state/nodeContext";
import type { FleetRig } from "../../state/useFleetStatus";
import { useFrameImage } from "../../state/useFrameImage";

const FRAME_ASPECT = 16 / 10;

function LastFrame({ rig }: { readonly rig: FleetRig }) {
  const last = rig.status?.recentImages?.at(-1);
  const { image } = useFrameImage(rig.client, rig.rigId, last?.index);
  const activity = rigActivity(rig.status, rig.error);

  return (
    <View className="overflow-hidden bg-black" style={{ aspectRatio: FRAME_ASPECT }}>
      {image?.state === "ready" ? (
        Platform.OS === "web" ? (
          <img
            src={image.uri}
            alt={last?.targetName || rig.name}
            decoding="async"
            style={{ width: "100%", height: "100%", objectFit: "cover", display: "block" }}
          />
        ) : (
          <Image source={{ uri: image.uri }} resizeMode="cover" style={{ width: "100%", height: "100%" }} />
        )
      ) : (
        <View className="flex-1 items-center justify-center gap-2">
          {rig.error ? (
            <>
              <WifiOff size={18} color="#71717a" />
              <Text className="text-xs text-zinc-500">Not reachable</Text>
            </>
          ) : image?.state === "loading" ? (
            <ActivityIndicator color="#71717a" />
          ) : (
            <>
              <ImageOff size={18} color="#52525b" />
              <Text className="text-xs text-zinc-500">No frames yet</Text>
            </>
          )}
        </View>
      )}
      <View className="absolute right-3 top-3">
        <StatusPill tone={activity.tone} label={activity.label} overlay />
      </View>
      {last ? (
        <View className="absolute bottom-0 left-0 right-0 bg-black/50 px-4 py-2">
          <Text className="text-xs font-medium text-zinc-100" numberOfLines={1}>
            {[last.targetName, last.filter && `${last.filter} ${last.exposureSec}s`, last.hfr ? `HFR ${last.hfr.toFixed(1)}` : undefined, ago(last.takenAt)]
              .filter(Boolean)
              .join(" · ")}
          </Text>
        </View>
      ) : null}
    </View>
  );
}

function Stat({ label, value }: { readonly label: string; readonly value: string }) {
  return (
    <Text className="text-xs text-muted-foreground">
      {`${label} `}
      <Text className="text-xs font-semibold text-foreground">{value}</Text>
    </Text>
  );
}

function RigCard({
  rig,
  onOpen,
  onAsk,
}: {
  readonly rig: FleetRig;
  readonly onOpen: () => void;
  readonly onAsk: (prompt: string) => void;
}) {
  const { status } = rig;
  const target = currentTarget(status);
  const running = status?.sequence?.running;
  const offlineDetail = rig.error ?? (status?.control.state === "offline" ? status.control.detail : undefined);

  return (
    <Pressable
      onPress={onOpen}
      className="flex-1 overflow-hidden rounded-2xl border border-border bg-card web:transition-colors web:hover:border-zinc-600"
    >
      <LastFrame rig={rig} />
      <View className="gap-2.5 p-4">
        <View className="flex-row items-baseline justify-between gap-2">
          <Text className="flex-1 text-base font-semibold" numberOfLines={1}>
            {rig.name}
          </Text>
          {rig.provider ? (
            <Text className="text-xs uppercase text-muted-foreground">{rig.provider}</Text>
          ) : null}
        </View>

        {offlineDetail ? (
          <>
            <Text className="text-sm text-muted-foreground" numberOfLines={2}>
              {offlineDetail}
            </Text>
            <Button
              variant="outline"
              size="sm"
              className="self-start"
              onPress={() => onAsk(`${rig.name} is offline: "${offlineDetail}". What should I check?`)}
            >
              <Text>Troubleshoot</Text>
            </Button>
          </>
        ) : status?.control.state === "notConfigured" ? (
          <View className="flex-row items-center justify-between gap-2">
            <Text className="text-sm text-muted-foreground">No NINA, ASCOM or INDI set up yet</Text>
            <Button variant="outline" size="sm" onPress={onOpen}>
              <Text>Set up</Text>
            </Button>
          </View>
        ) : (
          <>
            <View className="flex-row items-center justify-between gap-2">
              <Text className="flex-1 text-sm" numberOfLines={1}>
                {running && target ? target : status?.sequence?.loadedName ? `Ready · ${status.sequence.loadedName}` : "Ready · nothing running"}
              </Text>
              {running ? null : (
                <Button
                  variant="outline"
                  size="sm"
                  onPress={() => onAsk(`What should ${rig.name} shoot tonight?`)}
                >
                  <Text>Plan tonight</Text>
                </Button>
              )}
            </View>
            <View className="flex-row flex-wrap gap-x-3 gap-y-1">
              {status?.camera?.temperatureC !== undefined ? (
                <Stat label="Camera" value={`${status.camera.temperatureC.toFixed(0)}°C`} />
              ) : null}
              {status?.mount && !status.mount.parked ? (
                <Stat label="Alt" value={`${Math.round(status.mount.altitudeDeg)}°`} />
              ) : null}
              {status?.safe !== undefined ? <Stat label="Safety" value={status.safe ? "safe" : "unsafe"} /> : null}
            </View>
          </>
        )}
      </View>
    </Pressable>
  );
}

export function PairRigForm({ onDone }: { readonly onDone?: (() => void) | undefined }) {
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
    <View className="gap-3">
      <Text className="text-base font-semibold">Pair a Telescope</Text>
      <Text className="text-xs leading-relaxed text-muted-foreground">
        Run Mission Control Node on the computer connected to your telescope. Copy the pairing link from its tray icon and paste it here.
      </Text>
      <Input
        value={link}
        onChangeText={setLink}
        autoCapitalize="none"
        autoCorrect={false}
        placeholder="http://telescope:3790/#token=…"
        accessibilityLabel="Telescope pairing link"
        onSubmitEditing={() => void submit()}
      />
      {error ? (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      ) : null}
      <View className="flex-row gap-2">
        <Button className="flex-1" disabled={busy || !link.trim()} onPress={() => void submit()}>
          <Text>{busy ? "Pairing…" : "Pair"}</Text>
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

function PairCard({ alwaysOpen }: { readonly alwaysOpen: boolean }) {
  const [open, setOpen] = React.useState(false);
  if (open || alwaysOpen) {
    return (
      <View className="rounded-2xl border border-border bg-card p-4">
        <PairRigForm onDone={alwaysOpen ? undefined : () => setOpen(false)} />
      </View>
    );
  }
  return (
    <Pressable
      onPress={() => setOpen(true)}
      className="min-h-32 items-center justify-center gap-1.5 rounded-2xl border border-dashed border-border p-6 web:hover:bg-card"
    >
      <Plus size={18} color="#a1a1aa" />
      <Text className="text-sm text-muted-foreground">Pair a Telescope</Text>
    </Pressable>
  );
}

export function FleetView({
  rigs,
  onOpenRig,
  onAsk,
}: {
  readonly rigs: ReadonlyArray<FleetRig>;
  readonly onOpenRig: (rig: FleetRig) => void;
  readonly onAsk: (prompt: string) => void;
}) {
  const { nodes, nodesError } = useNode();
  const [width, setWidth] = React.useState(0);
  const columns = width >= 920 ? 3 : width >= 560 ? 2 : 1;
  const imaging = rigs.filter((rig) => rig.status?.sequence?.running).length;

  return (
    <View className="gap-5">
      <View className="gap-1">
        <Text className="text-2xl font-bold tracking-tight">Fleet</Text>
        <Text className="text-sm text-muted-foreground">
          {nodes === null
            ? "Loading rigs…"
            : rigs.length === 0
              ? "Pair your first telescope to get started."
              : `${rigs.length} ${rigs.length === 1 ? "rig" : "rigs"}${imaging ? ` · ${imaging} imaging` : ""}`}
        </Text>
      </View>
      {nodesError ? (
        <Alert variant="destructive">
          <AlertDescription>{nodesError}</AlertDescription>
        </Alert>
      ) : null}
      <View className="-m-2 flex-row flex-wrap" onLayout={(e) => setWidth(e.nativeEvent.layout.width)}>
        {rigs.map((rig) => (
          <View key={rig.key} className="p-2" style={{ width: `${100 / columns}%` }}>
            <RigCard rig={rig} onOpen={() => onOpenRig(rig)} onAsk={onAsk} />
          </View>
        ))}
        {nodes !== null ? (
          <View className="p-2" style={{ width: `${100 / columns}%` }}>
            <PairCard alwaysOpen={rigs.length === 0} />
          </View>
        ) : null}
      </View>
    </View>
  );
}
