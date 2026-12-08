import type { AgentChatTurn, AgentProviderKind } from "@mission-control/protocol/agents";
import {
  FRAME_BLOCK_LANGUAGE,
  fieldOfView,
  framingPrompt,
  parseFrameBlock,
  splitChatSegments,
  type Framing,
} from "@mission-control/protocol/framing";
import { Check, RotateCcw, Send } from "lucide-react-native";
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

interface ChatMessage extends AgentChatTurn {
  readonly id: number;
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
        const framing =
          segment.language === FRAME_BLOCK_LANGUAGE ? parseFrameBlock(segment.code) : null;
        if (framing) return <FramingBlock key={index} initial={framing} onUse={onUseText} />;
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
 * A conversation with a local agent CLI. Claude continues its own session by id; the other CLIs
 * get the earlier turns as a transcript.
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
  const { client, activeRigId } = useNode();
  const [messages, setMessages] = React.useState<ReadonlyArray<ChatMessage>>([]);
  const [sessionId, setSessionId] = React.useState<string | undefined>(undefined);
  const [input, setInput] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const nextId = React.useRef(1);

  // A prompt handed over from another tab (e.g. "Image this") replaces the message box once.
  const [seenDraft, setSeenDraft] = React.useState(draft?.nonce);
  if (draft && draft.nonce !== seenDraft) {
    setSeenDraft(draft.nonce);
    setInput(draft.text);
  }

  // Switching provider starts a new conversation; sessions don't carry across CLIs.
  const [chatProvider, setChatProvider] = React.useState(provider);
  if (provider !== chatProvider) {
    setChatProvider(provider);
    setMessages([]);
    setSessionId(undefined);
  }

  const send = async () => {
    const prompt = input.trim();
    if (!client || !provider || !prompt || busy) return;
    const history = messages.map(({ role, text }) => ({ role, text }));
    setMessages((prev) => [...prev, { id: nextId.current++, role: "user", text: prompt }]);
    setInput("");
    setBusy(true);
    setError(null);
    try {
      const res = await client.promptAgent({
        provider,
        prompt,
        ...(activeRigId ? { rigId: activeRigId } : {}),
        ...(sessionId ? { sessionId } : history.length > 0 ? { history } : {}),
      });
      if (res.sessionId) setSessionId(res.sessionId);
      setMessages((prev) => [...prev, { id: nextId.current++, role: "assistant", text: res.reply }]);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      setInput(prompt);
      setMessages((prev) => prev.slice(0, -1));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card>
      <CardHeader className="flex-row items-start justify-between gap-2 pb-3">
        <View className="flex-1">
          <CardTitle>Observatory Assistant</CardTitle>
          <CardDescription>
            {provider
              ? `Chatting with ${providerName ?? provider}. It can read rig status, plan targets, frame them with you, and run observatory tools.`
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
        {busy ? <Text className="text-xs text-muted-foreground">Working…</Text> : null}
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
          <Button disabled={busy || !provider || !input.trim()} onPress={() => void send()}>
            <Send size={13} color="#18181b" />
            <Text>{busy ? "Running…" : "Send"}</Text>
          </Button>
        </View>
      </CardContent>
    </Card>
  );
}
