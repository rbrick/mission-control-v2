import {
  agentToolLabel,
  type AgentChatTurn,
  type AgentProviderKind,
} from "@mission-control/protocol/agents";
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
import { Check, RotateCcw, Send, Square, Wrench } from "lucide-react-native";
import * as React from "react";
import { View } from "react-native";

import { Alert, AlertDescription } from "../../components/ui/alert";
import { Button } from "../../components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../../components/ui/card";
import { Input } from "../../components/ui/input";
import { Text } from "../../components/ui/text";
import { cn } from "../../lib/utils";
import { useNode } from "../../state/nodeContext";
import { FramingView } from "../framing/FramingView";
import { imageTargetPrompt, TargetGrid } from "../targets/TargetGrid";

interface ChatMessage extends AgentChatTurn {
  readonly id: number;
}

/** The turn being written right now: its text so far and the tool it is using. */
interface LiveTurn {
  readonly text: string;
  readonly tool?: string | undefined;
}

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

function AssistantReply({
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

/**
 * A conversation with a local agent CLI, streamed as it is written. Claude continues its own
 * session by id; the other CLIs get the earlier turns as a transcript.
 */
export function AgentChat({
  provider,
  providerName,
  draft,
}: {
  readonly provider: AgentProviderKind | undefined;
  readonly providerName: string | undefined;
  readonly draft: { readonly text: string; readonly nonce: number } | undefined;
}) {
  const { server: client, activeRigKey } = useNode();
  const [messages, setMessages] = React.useState<ReadonlyArray<ChatMessage>>([]);
  const [sessionId, setSessionId] = React.useState<string | undefined>(undefined);
  const [input, setInput] = React.useState("");
  const [live, setLive] = React.useState<LiveTurn | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const nextId = React.useRef(1);
  const abort = React.useRef<AbortController | null>(null);
  const busy = live !== null;

  // A prompt handed over from another tab (e.g. "Image this") replaces the message box once.
  const [seenDraft, setSeenDraft] = React.useState(draft?.nonce);
  if (draft && draft.nonce !== seenDraft) {
    setSeenDraft(draft.nonce);
    setInput(draft.text);
  }

  const stop = () => {
    abort.current?.abort();
    abort.current = null;
  };

  // Switching provider starts a new conversation; sessions don't carry across CLIs.
  const [chatProvider, setChatProvider] = React.useState(provider);
  if (provider !== chatProvider) {
    setChatProvider(provider);
    setMessages([]);
    setSessionId(undefined);
  }

  // Leaving the screen stops the agent rather than letting it run unseen.
  React.useEffect(() => stop, []);

  const send = async () => {
    const prompt = input.trim();
    if (!client || !provider || !prompt || busy) return;
    const history = messages.map(({ role, text }) => ({ role, text }));
    setMessages((prev) => [...prev, { id: nextId.current++, role: "user", text: prompt }]);
    setInput("");
    setError(null);
    setLive({ text: "" });
    const controller = new AbortController();
    abort.current = controller;
    let finished = false;
    const fail = (message: string) => {
      setError(message);
      setInput(prompt);
      setMessages((prev) => prev.slice(0, -1));
    };
    try {
      await client.streamAgentPrompt(
        {
          provider,
          prompt,
          ...(activeRigKey ? { rigId: activeRigKey } : {}),
          ...(sessionId ? { sessionId } : history.length > 0 ? { history } : {}),
        },
        (event) => {
          switch (event.type) {
            case "text":
              setLive((prev) => ({ text: (prev?.text ?? "") + event.text }));
              break;
            case "tool":
              // Text before a tool call is usually narration the final reply replaces.
              setLive({ text: "", tool: agentToolLabel(event.name) });
              break;
            case "done":
              finished = true;
              if (event.sessionId) setSessionId(event.sessionId);
              setMessages((prev) => [
                ...prev,
                { id: nextId.current++, role: "assistant", text: event.reply },
              ]);
              break;
            case "error":
              finished = true;
              fail(event.message);
              break;
          }
        },
        controller.signal,
      );
      if (!finished && !controller.signal.aborted) fail("The agent stopped without replying.");
    } catch (cause) {
      if (!controller.signal.aborted) fail(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (controller.signal.aborted && !finished) {
        setInput(prompt);
        setMessages((prev) => prev.slice(0, -1));
      }
      abort.current = null;
      setLive(null);
    }
  };

  return (
    <Card>
      <CardHeader className="flex-row items-start justify-between gap-2 pb-3">
        <View className="flex-1">
          <CardTitle>Observatory Assistant</CardTitle>
          <CardDescription>
            {provider
              ? `Chatting with ${providerName ?? provider}. It can read rig status, suggest and frame targets, and run observatory tools.`
              : "Sign in to a local agent above to start a conversation."}
          </CardDescription>
        </View>
        {messages.length > 0 ? (
          <Button
            variant="ghost"
            size="sm"
            disabled={busy}
            onPress={() => {
              setMessages([]);
              setSessionId(undefined);
            }}
          >
            <RotateCcw size={13} color="#a1a1aa" />
            <Text>New chat</Text>
          </Button>
        ) : null}
      </CardHeader>
      <CardContent className="gap-3">
        {messages.map((message) => (
          <View
            key={message.id}
            className={cn(
              "rounded-lg p-3",
              message.role === "user"
                ? "max-w-[85%] self-end bg-primary/15"
                : "self-stretch border border-border bg-muted/30",
            )}
          >
            {message.role === "user" ? (
              <Text className="text-sm">{message.text}</Text>
            ) : (
              <AssistantReply text={message.text} onUseText={setInput} />
            )}
          </View>
        ))}
        {live ? (
          <View className="gap-2 self-stretch rounded-lg border border-border bg-muted/30 p-3">
            {live.tool ? (
              <View className="flex-row items-center gap-1.5">
                <Wrench size={12} color="#a1a1aa" />
                <Text className="text-xs text-muted-foreground">{`Using ${live.tool}…`}</Text>
              </View>
            ) : null}
            {live.text ? (
              <Text className="text-sm leading-relaxed">{live.text}</Text>
            ) : live.tool ? null : (
              <Text className="text-xs text-muted-foreground">Thinking…</Text>
            )}
          </View>
        ) : null}
        {error ? (
          <Alert variant="destructive">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        ) : null}
        <View className="flex-row items-end gap-2">
          <Input
            className="h-auto min-h-10 flex-1"
            multiline
            value={input}
            onChangeText={setInput}
            editable={Boolean(provider)}
            placeholder="e.g. What's the best emission nebula tonight? Frame it for me."
          />
          {busy ? (
            <Button variant="outline" onPress={stop}>
              <Square size={13} color="#a1a1aa" />
              <Text>Stop</Text>
            </Button>
          ) : (
            <Button disabled={!provider || !input.trim()} onPress={() => void send()}>
              <Send size={13} color="#18181b" />
              <Text>Send</Text>
            </Button>
          )}
        </View>
      </CardContent>
    </Card>
  );
}
