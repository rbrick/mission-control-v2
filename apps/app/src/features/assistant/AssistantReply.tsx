import {
  FRAME_BLOCK_LANGUAGE,
  fieldOfView,
  framingPrompt,
  parseFrameBlock,
  splitChatSegments,
  type Framing,
} from "@mission-control/protocol/framing";
import {
  parseTargetsBlock,
  TARGETS_BLOCK_LANGUAGE,
  type ObservatoryTargetCandidate,
  type TargetsBlock as TargetsBlockData,
} from "@mission-control/protocol/targets";
import { Check } from "lucide-react-native";
import * as React from "react";
import { View } from "react-native";

import { Button } from "../../components/ui/button";
import { Text } from "../../components/ui/text";
import { cn } from "../../lib/utils";
import { useNode } from "../../state/nodeContext";
import { FramingView } from "../framing/FramingView";
import { imageTargetPrompt, TargetGrid } from "../targets/TargetGrid";

/** A framing card in the agent's reply; "Use this framing" puts the result in the message box. */
function FramingBlock({
  initial,
  onUse,
}: {
  readonly initial: Framing;
  readonly onUse: (text: string) => void;
}) {
  const { status } = useNode();
  const [framing, setFraming] = React.useState(initial);
  const [used, setUsed] = React.useState(false);
  const fov = status?.optics ? fieldOfView(status.optics) : undefined;
  return (
    <View className="my-2 max-w-xl gap-2 rounded-xl border border-border bg-card p-3">
      <FramingView
        value={framing}
        onChange={(next) => {
          setFraming(next);
          setUsed(false);
        }}
      />
      <View className="flex-row items-center gap-2">
        <Button
          size="sm"
          onPress={() => {
            const body = framingPrompt(
              framing,
              fov ? `${fov.widthDeg.toFixed(2)}° × ${fov.heightDeg.toFixed(2)}°` : undefined,
            );
            onUse(`Use this ${body.charAt(0).toLowerCase()}${body.slice(1)}`);
            setUsed(true);
          }}
        >
          <Text>Use this framing</Text>
        </Button>
        {used ? (
          <View className="flex-row items-center gap-1">
            <Check size={13} color="#a1a1aa" />
            <Text className="text-xs text-muted-foreground">Added to your message.</Text>
          </View>
        ) : null}
      </View>
    </View>
  );
}

/** Target cards the agent suggested; Frame opens the framing card right below them. */
function TargetsBlock({
  data,
  onUseText,
}: {
  readonly data: TargetsBlockData;
  readonly onUseText: (text: string) => void;
}) {
  const { client, activeRigId, status, refreshStatus } = useNode();
  const [framing, setFraming] = React.useState<Framing | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [message, setMessage] = React.useState<{ ok: boolean; text: string } | null>(null);
  const fov = status?.optics ? fieldOfView(status.optics) : data.fov;
  const label = (target: ObservatoryTargetCandidate) =>
    target.name ? `${target.id} (${target.name})` : target.id;

  const slew = async (target: ObservatoryTargetCandidate) => {
    if (!client) return;
    setBusy(true);
    setMessage(null);
    try {
      const res = await client.mountCommand(
        {
          action: "slew",
          target: { name: label(target), raDeg: target.raDeg, decDeg: target.decDeg },
          center: false,
        },
        activeRigId,
      );
      setMessage({ ok: true, text: res.result || `Slewing to ${label(target)}.` });
      await refreshStatus();
    } catch (cause) {
      setMessage({ ok: false, text: cause instanceof Error ? cause.message : String(cause) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <View className="my-2 gap-2">
      <TargetGrid
        targets={data.targets}
        fov={fov}
        busy={busy}
        canSlew={status?.control.state === "online"}
        onFrame={(target) =>
          setFraming({
            targetName: label(target),
            raDeg: target.raDeg,
            decDeg: target.decDeg,
            positionAngleDeg: 0,
          })
        }
        onImage={(target) => onUseText(imageTargetPrompt(target))}
        onSlew={(target) => void slew(target)}
      />
      {message ? (
        <Text className={cn("text-xs", message.ok ? "text-muted-foreground" : "text-destructive")}>
          {message.text}
        </Text>
      ) : null}
      {framing ? (
        <FramingBlock
          // A new target starts a fresh framing rather than keeping the last one's angle.
          key={framing.targetName}
          initial={framing}
          onUse={onUseText}
        />
      ) : null}
    </View>
  );
}

export function AssistantReply({
  text,
  onUseText,
}: {
  readonly text: string;
  readonly onUseText: (text: string) => void;
}) {
  return (
    <View className="gap-1">
      {splitChatSegments(text).map((segment, index) => {
        if (segment.type === "text") {
          return (
            <Text key={index} className="text-sm leading-relaxed">
              {segment.text}
            </Text>
          );
        }
        if (segment.language === FRAME_BLOCK_LANGUAGE) {
          const framing = parseFrameBlock(segment.code);
          if (framing) return <FramingBlock key={index} initial={framing} onUse={onUseText} />;
        }
        if (segment.language === TARGETS_BLOCK_LANGUAGE) {
          const targets = parseTargetsBlock(segment.code);
          if (targets) return <TargetsBlock key={index} data={targets} onUseText={onUseText} />;
        }
        return (
          <View key={index} className="rounded-md bg-muted p-2">
            <Text className="font-mono text-xs">{segment.code}</Text>
          </View>
        );
      })}
    </View>
  );
}
