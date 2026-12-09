import {
  FRAME_BLOCK_LANGUAGE,
  fieldOfView,
  framingPrompt,
  parseFrameBlock,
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
import { Renderer, useMarkdown } from "react-native-marked";
import { useUniwind } from "uniwind";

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

// Markdown stays with react-native-marked. Only the reserved tool fences become app components.
class AssistantMarkdownRenderer extends Renderer {
  constructor(
    private readonly streaming: boolean,
    private readonly onUseText: (text: string) => void,
  ) {
    super();
  }

  override code(...args: Parameters<Renderer["code"]>) {
    const [code, info = ""] = args;
    const language = info.trim().split(/\s+/, 1)[0]?.toLowerCase();
    if (language === FRAME_BLOCK_LANGUAGE || language === TARGETS_BLOCK_LANGUAGE) {
      if (this.streaming) return null;
      if (language === FRAME_BLOCK_LANGUAGE) {
        const framing = parseFrameBlock(code);
        return framing ? <FramingBlock initial={framing} onUse={this.onUseText} /> : null;
      }
      const data = parseTargetsBlock(code);
      return data ? <TargetsBlock data={data} onUseText={this.onUseText} /> : null;
    }
    if (this.streaming && language && [FRAME_BLOCK_LANGUAGE, TARGETS_BLOCK_LANGUAGE].some((tag) => tag.startsWith(language))) {
      return null;
    }
    return super.code(...args);
  }

  override link(...args: Parameters<Renderer["link"]>) {
    return /^https?:\/\//i.test(args[1]) ? super.link(...args) : this.text(args[0], args[2]);
  }

  override image(...args: Parameters<Renderer["image"]>) {
    return /^https?:\/\//i.test(args[0]) ? super.image(...args) : this.text(args[1] ?? "");
  }

  override linkImage(...args: Parameters<Renderer["linkImage"]>) {
    return /^https?:\/\//i.test(args[0]) ? super.linkImage(...args) : this.image(args[1], args[2], args[3]);
  }
}

const MARKDOWN_STYLES = {
  text: { fontSize: 14, lineHeight: 21 },
  li: { fontSize: 14, lineHeight: 21 },
  h1: { fontSize: 19, lineHeight: 26 },
  h2: { fontSize: 17, lineHeight: 24 },
  h3: { fontSize: 15, lineHeight: 22 },
};

export const AssistantReply = React.memo(function AssistantReply({
  text,
  onUseText,
  streaming = false,
}: {
  readonly text: string;
  readonly onUseText: (text: string) => void;
  readonly streaming?: boolean;
}) {
  const { theme } = useUniwind();
  // Each parse starts the library's key counter over, so streamed text can reuse existing nodes.
  const renderer = React.useMemo(() => new AssistantMarkdownRenderer(streaming, onUseText), [text, streaming, onUseText]);
  const elements = useMarkdown(text, {
    renderer,
    colorScheme: theme === "light" ? "light" : "dark",
    styles: MARKDOWN_STYLES,
  });
  return (
    <View className="gap-1">
      {elements.map((element, index) => <React.Fragment key={index}>{element}</React.Fragment>)}
    </View>
  );
});
