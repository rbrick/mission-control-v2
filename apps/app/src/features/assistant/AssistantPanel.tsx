import {
  agentToolLabel,
  type AgentProviderKind,
  type AgentProviderStatus,
} from "@discovery/protocol/agents";
import { ArrowUp, Check, RotateCcw, Sparkles, Square, X } from "lucide-react-native";
import * as React from "react";
import { ActivityIndicator, Platform, Pressable, ScrollView, TextInput, View } from "react-native";

import { Button } from "../../components/ui/button";
import { Text } from "../../components/ui/text";
import {
  newConversationId,
  saveConversation,
  titleFor,
  type SavedConversation,
  type SavedMessage,
} from "../../lib/conversations";
import { useNode } from "../../state/nodeContext";
import { AssistantReply } from "./AssistantReply";
import { AssistantModelPicker } from "./AssistantModelPicker";

type ChatMessage = SavedMessage;

interface LiveTurn {
  readonly text: string;
  readonly steps: ReadonlyArray<string>;
}

/** Text handed to the assistant from elsewhere in the app; `send` runs it straight away. */
export interface AssistantRequest {
  readonly text: string;
  readonly nonce: number;
  readonly send: boolean;
}

function Steps({ steps, running }: { readonly steps: ReadonlyArray<string>; readonly running: boolean }) {
  return (
    <View className="gap-1">
      {steps.map((step, i) => {
        const current = running && i === steps.length - 1;
        return (
          <View key={`${i}-${step}`} className="flex-row items-center gap-2 rounded-lg border border-border px-2.5 py-1.5">
            {current ? <ActivityIndicator size="small" color="#a1a1aa" /> : <Check size={12} color="#22c55e" />}
            <Text className="flex-1 text-xs text-muted-foreground" numberOfLines={1}>
              {step.charAt(0).toUpperCase() + step.slice(1)}
            </Text>
          </View>
        );
      })}
    </View>
  );
}

/**
 * The assistant, beside whatever page is open and about the rig on it (or the whole fleet).
 * Claude continues its own session by id; the other CLIs get the earlier turns as a transcript.
 */
export function AssistantPanel({
  open,
  rigKey,
  scopeLabel,
  request,
  onClose,
  onOpenSettings,
  onRequestHandled,
  conversation,
  variant = "panel",
  emptyState,
}: {
  readonly open: boolean;
  readonly rigKey: string | undefined;
  readonly scopeLabel: string;
  readonly request: AssistantRequest | undefined;
  readonly onClose: () => void;
  readonly onOpenSettings: () => void;
  /** Called once a handed-over request has been taken, so it isn't taken again. */
  readonly onRequestHandled?: (() => void) | undefined;
  /** A saved conversation to continue; a new one starts when omitted. */
  readonly conversation?: SavedConversation | undefined;
  /** `page` is the HAL page: no close button, and `emptyState` greets an empty chat. */
  readonly variant?: "panel" | "page";
  readonly emptyState?: React.ReactNode;
}) {
  const { server, refreshConfig, refreshStatus } = useNode();
  const [providers, setProviders] = React.useState<ReadonlyArray<AgentProviderStatus> | null>(null);
  const [providerId, setProviderId] = React.useState<AgentProviderKind>();
  const [models, setModels] = React.useState<Partial<Record<AgentProviderKind, string>>>({});
  const [conversationId, setConversationId] = React.useState(() => conversation?.id ?? newConversationId());
  const [messages, setMessages] = React.useState<ReadonlyArray<ChatMessage>>(() => conversation?.messages ?? []);
  const [session, setSession] = React.useState<{ id: string; key: string } | undefined>(() => conversation?.session);
  const [input, setInput] = React.useState("");
  const [live, setLive] = React.useState<LiveTurn | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const nextId = React.useRef(Math.max(0, ...(conversation?.messages ?? []).map((m) => m.id)) + 1);
  const loaded = React.useRef(messages);
  const abort = React.useRef<AbortController | null>(null);
  const scroll = React.useRef<React.ComponentRef<typeof ScrollView>>(null);
  const webScroll = React.useRef<HTMLDivElement | null>(null);
  const composer = React.useRef<React.ComponentRef<typeof TextInput>>(null);
  const busy = live !== null;

  React.useEffect(() => {
    if (Platform.OS !== "web") return;
    const el = webScroll.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, [messages.length, live?.text, live?.steps.length, error]);

  const signedIn = (providers ?? []).filter((p) => p.installed && p.authenticated);
  const provider = signedIn.find((p) => p.id === providerId) ?? signedIn[0];
  const model = provider ? models[provider.id] : undefined;
  const sessionKey = JSON.stringify([provider?.id, model, rigKey]);
  const sessionId = session?.key === sessionKey ? session.id : undefined;

  const loadProviders = React.useCallback(() => {
    if (!server) return;
    void server
      .listAgentProviders()
      .then((res) => setProviders(res.providers))
      .catch(() => setProviders([]));
  }, [server]);
  React.useEffect(() => {
    if (open) loadProviders();
  }, [open, loadProviders]);
  React.useEffect(() => () => abort.current?.abort(), []);
  // Opening the panel puts the cursor in the message box.
  React.useEffect(() => {
    if (open) composer.current?.focus();
  }, [open]);

  // Keep the conversation on this device after each finished turn, not on just opening it.
  React.useEffect(() => {
    if (messages === loaded.current || messages.length === 0 || busy) return;
    saveConversation({
      id: conversationId,
      title: titleFor(messages),
      updatedAt: Date.now(),
      rigKey,
      scopeLabel,
      session,
      messages,
    });
  }, [messages, session, busy, conversationId]);

  const reset = () => {
    setConversationId(newConversationId());
    loaded.current = [];
    setMessages([]);
    setSession(undefined);
    setError(null);
  };

  const send = async (text: string) => {
    const prompt = text.trim();
    if (!server || !provider || !prompt || abort.current) return;
    const history = messages.map(({ role, text: t }) => ({ role, text: t }));
    setMessages((prev) => [...prev, { id: nextId.current++, role: "user", text: prompt }]);
    setInput("");
    setError(null);
    setLive({ text: "", steps: [] });
    const controller = new AbortController();
    abort.current = controller;
    let finished = false;
    let steps: string[] = [];
    const fail = (message: string) => {
      setError(message);
      setInput(prompt);
      setMessages((prev) => prev.slice(0, -1));
    };
    try {
      await server.streamAgentPrompt(
        {
          provider: provider.id,
          prompt,
          ...(model ? { model } : {}),
          ...(rigKey ? { rigId: rigKey } : {}),
          ...(sessionId ? { sessionId } : history.length > 0 ? { history } : {}),
        },
        (event) => {
          switch (event.type) {
            case "text":
              setLive((prev) => ({ steps, text: (prev?.text ?? "") + event.text }));
              break;
            case "tool":
              steps = [...steps, agentToolLabel(event.name)];
              // Text before a tool call is usually narration the final reply replaces.
              setLive({ text: "", steps });
              break;
            case "done":
              finished = true;
              if (event.sessionId) setSession({ id: event.sessionId, key: sessionKey });
              setMessages((prev) => [...prev, { id: nextId.current++, role: "assistant", text: event.reply, steps }]);
              break;
            case "error":
              finished = true;
              fail(event.message);
              break;
          }
        },
        controller.signal,
      );
      if (!finished && !controller.signal.aborted) fail("The assistant stopped without replying.");
    } catch (cause) {
      if (!controller.signal.aborted) fail(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (controller.signal.aborted && !finished) {
        setInput(prompt);
        setMessages((prev) => prev.slice(0, -1));
      }
      if (steps.length > 0) {
        void refreshConfig();
        void refreshStatus();
      }
      abort.current = null;
      setLive(null);
    }
  };

  // A request from a button elsewhere ("Plan tonight", the command bar) arrives once.
  const [seen, setSeen] = React.useState<number>();
  const [pendingSend, setPendingSend] = React.useState<string | null>(null);
  if (request && request.nonce !== seen) {
    setSeen(request.nonce);
    if (request.send) setPendingSend(request.text);
    else setInput(request.text);
  }
  React.useEffect(() => {
    if (seen !== undefined) onRequestHandled?.();
  }, [seen]);
  // Runs a handed-over prompt once the signed-in providers are known.
  React.useEffect(() => {
    if (pendingSend === null || providers === null) return;
    setPendingSend(null);
    if (provider) void send(pendingSend);
    else setInput(pendingSend);
  }, [pendingSend, providers]);

  const suggestions = rigKey
    ? ["What's up tonight?", "Why did HFR change?", "Park at dawn"]
    : ["Which rig has the best sky tonight?", "Is everything safe?", "Plan tonight for every rig"];

  const renderComposer = (modelTrigger?: React.ReactNode) => (
    <View className="flex-row items-end gap-2 rounded-2xl border border-border bg-card p-2">
      {modelTrigger}
      <TextInput
        ref={composer}
        className="max-h-40 min-h-8 flex-1 py-1.5 text-sm text-foreground web:outline-none web:resize-none"
        numberOfLines={1}
        placeholderTextColor="#71717a"
        multiline
        value={input}
        onChangeText={setInput}
        editable={Boolean(provider)}
        placeholder={rigKey ? `Message about ${scopeLabel}…` : "Message about your rigs…"}
        onKeyPress={(e) => {
          const native = e.nativeEvent as { key: string; shiftKey?: boolean };
          if (native.key === "Enter" && !native.shiftKey) {
            e.preventDefault();
            void send(input);
          }
        }}
      />
      {busy ? (
        <Button size="icon" variant="secondary" className="size-8 rounded-full" accessibilityLabel="Stop" onPress={() => abort.current?.abort()}>
          <Square size={12} color="#fafafa" />
        </Button>
      ) : (
        <Button
          size="icon"
          className="size-8 rounded-full"
          accessibilityLabel="Send"
          disabled={!provider || !input.trim()}
          onPress={() => void send(input)}
        >
          <ArrowUp size={15} color="#18181b" />
        </Button>
      )}
    </View>
  );

  return (
    <View className="flex-1 bg-background">
      <View className="flex-row items-center gap-3 border-b border-border px-4 py-3">
        <Sparkles size={16} color="#a5b4fc" />
        <View className="min-w-0 flex-1">
          <Text className="text-sm font-semibold" numberOfLines={1}>
            {variant === "page" && messages.length > 0 ? titleFor(messages) : "HAL"}
          </Text>
          <Text className="text-xs text-muted-foreground" numberOfLines={1}>
            About {scopeLabel}
          </Text>
        </View>
        {messages.length > 0 ? (
          <Button variant="ghost" size="icon" disabled={busy} accessibilityLabel="New conversation" onPress={reset}>
            <RotateCcw size={14} color="#a1a1aa" />
          </Button>
        ) : null}
        {variant === "panel" ? (
          <Button variant="ghost" size="icon" accessibilityLabel="Close HAL" onPress={onClose}>
            <X size={16} color="#a1a1aa" />
          </Button>
        ) : null}
      </View>

      {(() => {
        const messageList = (
          <>
            {providers !== null && !provider ? (
              <View className="gap-3 rounded-xl border border-border p-4">
                <Text className="text-sm">
                  Sign in to an assistant harness on your Discovery server.
                </Text>
                <Button size="sm" className="self-start" onPress={onOpenSettings}>
                  <Text>Open settings</Text>
                </Button>
              </View>
            ) : messages.length === 0 && !live && emptyState ? (
              emptyState
            ) : messages.length === 0 && !live ? (
              <Text className="text-sm text-muted-foreground">
                {rigKey
                  ? `Ask about ${scopeLabel}, or tell it what to do. It can read the rig, pick and frame targets, build the plan and run equipment.`
                  : "Ask about any of your rigs, or tell one what to do."}
              </Text>
            ) : null}

            {messages.map((message) =>
              message.role === "user" ? (
                <View key={message.id} className="max-w-[88%] self-end rounded-2xl bg-muted px-3.5 py-2.5">
                  <Text className="text-sm">{message.text}</Text>
                </View>
              ) : (
                <View key={message.id} className="gap-2">
                  {message.steps && message.steps.length > 0 ? <Steps steps={message.steps} running={false} /> : null}
                  <AssistantReply text={message.text} onUseText={setInput} />
                </View>
              ),
            )}
            {live ? (
              <View className="gap-2">
                <Steps steps={live.steps} running />
                {live.text ? (
                  <AssistantReply text={live.text} onUseText={setInput} streaming />
                ) : live.steps.length === 0 ? (
                  <Text className="text-xs text-muted-foreground">Thinking…</Text>
                ) : null}
              </View>
            ) : null}
            {error ? <Text className="text-sm text-destructive">{error}</Text> : null}
          </>
        );
        return Platform.OS === "web" ? (
          <div
            ref={webScroll}
            style={{
              flex: "1 1 0",
              minHeight: 0,
              overflowY: "auto",
              overscrollBehaviorY: "contain",
              contain: "layout paint",
              willChange: "scroll-position",
              transform: "translateZ(0)",
            }}
          >
            <View className="gap-4 p-4">{messageList}</View>
          </div>
        ) : (
          <ScrollView
            ref={scroll}
            className="flex-1"
            contentContainerClassName="gap-4 p-4"
            onContentSizeChange={() => scroll.current?.scrollToEnd({ animated: !busy })}
          >
            {messageList}
          </ScrollView>
        );
      })()}

      <View className="gap-2 p-3">
        {messages.length === 0 && provider ? (
          <View className="flex-row flex-wrap gap-1.5">
            {suggestions.map((s) => (
              <Pressable
                key={s}
                onPress={() => void send(s)}
                className="rounded-full border border-border px-3 py-1.5 web:hover:bg-muted"
              >
                <Text className="text-xs text-muted-foreground">{s}</Text>
              </Pressable>
            ))}
          </View>
        ) : null}
        {provider ? (
          <AssistantModelPicker
            provider={provider}
            providers={signedIn}
            model={model}
            disabled={busy}
            onProvider={(id) => {
              if (id === provider.id) return;
              setProviderId(id);
              setSession(undefined);
              setError(null);
            }}
            onModel={(id) => {
              if (id === model) return;
              setModels((prev) => ({ ...prev, [provider.id]: id }));
              setSession(undefined);
              setError(null);
            }}
          >
            {renderComposer}
          </AssistantModelPicker>
        ) : renderComposer()}
      </View>
    </View>
  );
}
